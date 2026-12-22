// SPDX-License-Identifier: AGPL-3.0-or-later
// Digital Humanities (Standoff Graph Arena, Quantitative Cliodynamics/SIR/Linguistic DAE Models,
// Nelson-Oppen Humanities Coordinator) & Multi-Physics / FMI Co-Simulation Suite
// (WasmCosimMaster, MultiphysicsPortCoupler, LiveCosimOrchestrator).
//
// Wired onto `core/math`, `mem/arena`, `dae/{dae-model,dae-builder}`, `math/ode`, and `text/string`.

import { abs, isFinite, max, min } from "../../core/math";
import { alloc, arenaMark, arenaReset, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import {
  DAE_CAUS_LOCAL,
  DAE_KIND_DYNAMIC,
  DAE_OP_DIV,
  DAE_OP_MUL,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_TYPE_REAL,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_PARAM,
  DAE_VFLAG_STATE,
  DaeModel,
  daeEvalEqRhs,
  daeLoadStartVector,
  daeNew,
} from "../../dae/dae-model";
import {
  daeAdd,
  daeAddParam,
  daeAddSimpleEq,
  daeAddStateVar,
  daeAddVar,
  daeDiv,
  daeExprBin,
  daeExprDerVar,
  daeExprNeg,
  daeExprReal,
  daeExprVar,
  daeMul,
  daePow,
  daeSub,
} from "../../dae/dae-builder";
import { rk4Step } from "../../math/ode";
import { String } from "../../text/string";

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

function clampF64Hum(x: f64, lo: f64, hi: f64): f64 {
  return min(hi, max(lo, x));
}

// ============================================================================
// Internal Arena-Backed String Interner (zero generics, strict unsafe)
// ============================================================================

function humFnv1a32(p: usize, len: i32): u32 {
  let h: u32 = 2166136261u32;
  unsafe {
    let bytes: u8* = p as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      h = (h ^ (bytes[i] as u32)) * 16777619u32;
    }
  }
  return h;
}

class HumStringInterner {
  count: i32;
  cap: i32;
  offsets: i32*;
  lens: i32*;
  hashes: u32*;
  buckets: i32*;
  bucketMask: i32;
  bytes: u8*;
  byteLen: i32;
  byteCap: i32;

  static create(initEntries: i32, initBytes: i32): HumStringInterner {
    let ec: i32 = initEntries if initEntries >= 16 else 64;
    let bc: i32 = 32;
    while (bc < ec * 2) bc = bc * 2;
    let byteC: i32 = initBytes if initBytes >= 256 else 4096;
    let si: HumStringInterner = 0 as HumStringInterner;
    unsafe {
      si = alloc(sizeof(HumStringInterner)) as HumStringInterner;
      si.count = 0;
      si.cap = ec;
      si.bucketMask = bc - 1;
      si.byteLen = 0;
      si.byteCap = byteC;
      si.offsets = alloc((ec as usize) * 4usize) as i32*;
      si.lens = alloc((ec as usize) * 4usize) as i32*;
      si.hashes = alloc((ec as usize) * 4usize) as u32*;
      si.buckets = alloc((bc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < bc; i += 1) si.buckets[i] = -1;
      si.bytes = alloc(byteC as usize) as u8*;
    }
    return si;
  }

  rehash(newBucketCount: i32): void {
    let mask: i32 = newBucketCount - 1;
    unsafe {
      let nb: i32* = alloc((newBucketCount as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < newBucketCount; i += 1) nb[i] = -1;
      for (let id: i32 = 0; id < this.count; id += 1) {
        let slot: i32 = (this.hashes[id] as i32) & mask;
        while (nb[slot] >= 0) slot = (slot + 1) & mask;
        nb[slot] = id;
      }
      this.buckets = nb;
      this.bucketMask = mask;
    }
  }

  growEntries(): void {
    let nc: i32 = this.cap * 2;
    unsafe {
      let nOff: i32* = alloc((nc as usize) * 4usize) as i32*;
      let nLen: i32* = alloc((nc as usize) * 4usize) as i32*;
      let nHash: u32* = alloc((nc as usize) * 4usize) as u32*;
      for (let i: i32 = 0; i < this.count; i += 1) {
        nOff[i] = this.offsets[i];
        nLen[i] = this.lens[i];
        nHash[i] = this.hashes[i];
      }
      this.offsets = nOff;
      this.lens = nLen;
      this.hashes = nHash;
      this.cap = nc;
    }
  }

  growBytes(need: i32): void {
    let nc: i32 = this.byteCap * 2;
    while (nc < this.byteLen + need) nc = nc * 2;
    unsafe {
      let nb: u8* = alloc(nc as usize) as u8*;
      for (let i: i32 = 0; i < this.byteLen; i += 1) nb[i] = this.bytes[i];
      this.bytes = nb;
      this.byteCap = nc;
    }
  }

  intern(p: usize, len: i32): i32 {
    let n: i32 = len if len > 0 else 0;
    let h: u32 = humFnv1a32(p, n);
    unsafe {
      let slot: i32 = (h as i32) & this.bucketMask;
      while (this.buckets[slot] >= 0) {
        let id: i32 = this.buckets[slot];
        if (this.hashes[id] == h && this.lens[id] == n) {
          let off: i32 = this.offsets[id];
          let src: u8* = p as u8*;
          let matched: bool = true;
          for (let i: i32 = 0; i < n; i += 1) {
            if (this.bytes[off + i] != src[i]) {
              matched = false;
              break;
            }
          }
          if (matched) return id;
        }
        slot = (slot + 1) & this.bucketMask;
      }

      if (this.count >= this.cap) this.growEntries();
      if ((this.count + 1) * 2 > (this.bucketMask + 1)) {
        this.rehash((this.bucketMask + 1) * 2);
      }
      if (this.byteLen + n > this.byteCap) this.growBytes(n);

      let newId: i32 = this.count;
      let off: i32 = this.byteLen;
      let src: u8* = p as u8*;
      for (let i: i32 = 0; i < n; i += 1) this.bytes[off + i] = src[i];
      this.offsets[newId] = off;
      this.lens[newId] = n;
      this.hashes[newId] = h;
      this.byteLen = off + n;
      this.count = newId + 1;

      let ins: i32 = (h as i32) & this.bucketMask;
      while (this.buckets[ins] >= 0) ins = (ins + 1) & this.bucketMask;
      this.buckets[ins] = newId;
      return newId;
    }
  }
}

// ============================================================================
// 1. StandoffGraphArena (Zero-GC SoA Standoff Annotations)
// ============================================================================

export class StandoffGraphArena {
  textPtr: usize;
  textLen: i32;

  interner: HumStringInterner;
  layerCountVal: i32;
  kindCountVal: i32;

  spanCountVal: i32;
  spanCap: i32;
  spanLayerIds: i32*;
  spanKindIds: i32*;
  spanStarts: i32*;
  spanEnds: i32*;
  spanParents: i32*;
  spanFirstOutEdge: i32*;

  edgeCountVal: i32;
  edgeCap: i32;
  edgeKindIds: i32*;
  edgeSourceSpans: i32*;
  edgeTargetSpans: i32*;
  edgeLabelIds: i32*;
  edgeNextOut: i32*;

  static create(initSpanCap: i32, initEdgeCap: i32): StandoffGraphArena {
    let sCap: i32 = initSpanCap if initSpanCap > 16 else 256;
    let eCap: i32 = initEdgeCap if initEdgeCap > 16 else 256;
    let g: StandoffGraphArena = 0 as StandoffGraphArena;
    unsafe {
      g = alloc(sizeof(StandoffGraphArena)) as StandoffGraphArena;
      g.textPtr = 0;
      g.textLen = 0;
      g.interner = HumStringInterner.create(64, 2048);
      g.layerCountVal = 0;
      g.kindCountVal = 0;

      g.spanCountVal = 0;
      g.spanCap = sCap;
      g.spanLayerIds = alloc((sCap as usize) * 4usize) as i32*;
      g.spanKindIds = alloc((sCap as usize) * 4usize) as i32*;
      g.spanStarts = alloc((sCap as usize) * 4usize) as i32*;
      g.spanEnds = alloc((sCap as usize) * 4usize) as i32*;
      g.spanParents = alloc((sCap as usize) * 4usize) as i32*;
      g.spanFirstOutEdge = alloc((sCap as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < sCap; i += 1) {
        g.spanParents[i] = -1;
        g.spanFirstOutEdge[i] = -1;
      }

      g.edgeCountVal = 0;
      g.edgeCap = eCap;
      g.edgeKindIds = alloc((eCap as usize) * 4usize) as i32*;
      g.edgeSourceSpans = alloc((eCap as usize) * 4usize) as i32*;
      g.edgeTargetSpans = alloc((eCap as usize) * 4usize) as i32*;
      g.edgeLabelIds = alloc((eCap as usize) * 4usize) as i32*;
      g.edgeNextOut = alloc((eCap as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < eCap; i += 1) {
        g.edgeLabelIds[i] = -1;
        g.edgeNextOut[i] = -1;
      }
    }
    return g;
  }

  setText(textPtr: usize, textLen: i32): void {
    this.textPtr = textPtr;
    this.textLen = textLen;
  }

  internLayer(namePtr: usize, nameLen: i32): LayerId {
    let before: i32 = this.interner.count;
    let id: i32 = this.interner.intern(namePtr, nameLen);
    if (this.interner.count > before) this.layerCountVal = this.layerCountVal + 1;
    return id as LayerId;
  }

  internKind(namePtr: usize, nameLen: i32): KindId {
    let before: i32 = this.interner.count;
    let id: i32 = this.interner.intern(namePtr, nameLen);
    if (this.interner.count > before) this.kindCountVal = this.kindCountVal + 1;
    return id as KindId;
  }

  addSpan(layerId: LayerId, kindId: KindId, startOffset: i32, endOffset: i32, parentSpan: SpanId): SpanId {
    if ((layerId as i32) < 0 || (kindId as i32) < 0 || startOffset < 0 || startOffset > endOffset) {
      return (-1) as SpanId;
    }
    let pId: i32 = parentSpan as i32;
    if (pId != -1 && (pId < 0 || pId >= this.spanCountVal)) return (-1) as SpanId;
    if (this.spanCountVal >= this.spanCap) standoffGrowSpans(this);

    unsafe {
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
  }

  addEdge(kindId: KindId, srcSpan: SpanId, tgtSpan: SpanId, labelPtr: usize, labelLen: i32): StandoffEdgeId {
    let sId: i32 = srcSpan as i32;
    let tId: i32 = tgtSpan as i32;
    if ((kindId as i32) < 0 || sId < 0 || sId >= this.spanCountVal || tId < 0 || tId >= this.spanCountVal) {
      return (-1) as StandoffEdgeId;
    }
    if (this.edgeCountVal >= this.edgeCap) standoffGrowEdges(this);

    unsafe {
      let id: i32 = this.edgeCountVal;
      this.edgeCountVal = id + 1;
      this.edgeKindIds[id] = kindId as i32;
      this.edgeSourceSpans[id] = sId;
      this.edgeTargetSpans[id] = tId;
      this.edgeLabelIds[id] = this.interner.intern(labelPtr, labelLen) if (labelPtr != 0 && labelLen > 0) else -1;
      this.edgeNextOut[id] = this.spanFirstOutEdge[sId];
      this.spanFirstOutEdge[sId] = id;
      return id as StandoffEdgeId;
    }
  }

  getSpanStart(spanId: SpanId): i32 {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return -1;
    unsafe { return this.spanStarts[i]; }
  }

  getSpanEnd(spanId: SpanId): i32 {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return -1;
    unsafe { return this.spanEnds[i]; }
  }

  getSpanLayer(spanId: SpanId): LayerId {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return (-1) as LayerId;
    unsafe { return this.spanLayerIds[i] as LayerId; }
  }

  getSpanParent(spanId: SpanId): SpanId {
    let i: i32 = spanId as i32;
    if (i < 0 || i >= this.spanCountVal) return (-1) as SpanId;
    unsafe { return this.spanParents[i] as SpanId; }
  }

  queryOverlappingSpans(start: i32, end: i32, layerFilter: i32, outIds: SpanId*, maxOut: i32): i32 {
    return standoffQueryOverlappingKernel(this, start, end, layerFilter, outIds, maxOut);
  }

  queryContainedSpans(start: i32, end: i32, layerFilter: i32, outIds: SpanId*, maxOut: i32): i32 {
    return standoffQueryContainedKernel(this, start, end, layerFilter, outIds, maxOut);
  }

  getEdgesFrom(spanId: SpanId, outEdges: StandoffEdgeId*, maxOut: i32): i32 {
    return standoffEdgesFromKernel(this, spanId, outEdges, maxOut);
  }

  spanCount(): i32 { return this.spanCountVal; }
  edgeCount(): i32 { return this.edgeCountVal; }
  byteLength(): i32 { return this.spanCap * 24 + this.edgeCap * 20; }

  reset(): void {
    this.textPtr = 0;
    this.textLen = 0;
    this.spanCountVal = 0;
    this.edgeCountVal = 0;
    unsafe {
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
}

function standoffGrowSpans(g: StandoffGraphArena): void {
  let nc: i32 = g.spanCap * 2;
  unsafe {
    let nl: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nk: i32* = alloc((nc as usize) * 4usize) as i32*;
    let ns: i32* = alloc((nc as usize) * 4usize) as i32*;
    let ne: i32* = alloc((nc as usize) * 4usize) as i32*;
    let np: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nf: i32* = alloc((nc as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < g.spanCap; i += 1) {
      nl[i] = g.spanLayerIds[i]; nk[i] = g.spanKindIds[i];
      ns[i] = g.spanStarts[i]; ne[i] = g.spanEnds[i];
      np[i] = g.spanParents[i]; nf[i] = g.spanFirstOutEdge[i];
    }
    for (let i: i32 = g.spanCap; i < nc; i += 1) {
      np[i] = -1;
      nf[i] = -1;
    }
    g.spanLayerIds = nl; g.spanKindIds = nk; g.spanStarts = ns;
    g.spanEnds = ne; g.spanParents = np; g.spanFirstOutEdge = nf;
    g.spanCap = nc;
  }
}

function standoffGrowEdges(g: StandoffGraphArena): void {
  let nc: i32 = g.edgeCap * 2;
  unsafe {
    let nk: i32* = alloc((nc as usize) * 4usize) as i32*;
    let ns: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nt: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nl: i32* = alloc((nc as usize) * 4usize) as i32*;
    let nn: i32* = alloc((nc as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < g.edgeCap; i += 1) {
      nk[i] = g.edgeKindIds[i]; ns[i] = g.edgeSourceSpans[i];
      nt[i] = g.edgeTargetSpans[i]; nl[i] = g.edgeLabelIds[i];
      nn[i] = g.edgeNextOut[i];
    }
    for (let i: i32 = g.edgeCap; i < nc; i += 1) {
      nl[i] = -1;
      nn[i] = -1;
    }
    g.edgeKindIds = nk; g.edgeSourceSpans = ns; g.edgeTargetSpans = nt;
    g.edgeLabelIds = nl; g.edgeNextOut = nn;
    g.edgeCap = nc;
  }
}

function standoffQueryOverlappingKernel(
  g: StandoffGraphArena,
  start: i32,
  end: i32,
  layerFilter: i32,
  outIds: SpanId*,
  maxOut: i32
): i32 {
  if (start < 0 || start > end || maxOut <= 0) return 0;
  let found: i32 = 0;
  unsafe {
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
  }
  return found if found < maxOut else maxOut;
}

function standoffQueryContainedKernel(
  g: StandoffGraphArena,
  start: i32,
  end: i32,
  layerFilter: i32,
  outIds: SpanId*,
  maxOut: i32
): i32 {
  if (start < 0 || start > end || maxOut <= 0) return 0;
  let found: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < g.spanCountVal; i += 1) {
      if (layerFilter >= 0 && g.spanLayerIds[i] != layerFilter) continue;
      if (g.spanStarts[i] >= start && g.spanEnds[i] <= end) {
        if (found < maxOut) outIds[found] = i as SpanId;
        found += 1;
      }
    }
  }
  return found if found < maxOut else maxOut;
}

function standoffEdgesFromKernel(
  g: StandoffGraphArena,
  spanId: SpanId,
  outEdges: StandoffEdgeId*,
  maxOut: i32
): i32 {
  let sId: i32 = spanId as i32;
  if (sId < 0 || sId >= g.spanCountVal || maxOut <= 0) return 0;
  let count: i32 = 0;
  unsafe {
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

  static defaults(): CliodynamicsConfig {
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

  static defaults(): EpidemicConfig {
    return EpidemicConfig { beta: 0.3, gamma: 0.1, n0: 1000.0, s0: 999.0, i0: 1.0, r0: 0.0 };
  }
}

export struct LinguisticConfig {
  prestige: f64;
  volatility: f64;
  x0: f64;

  static defaults(): LinguisticConfig {
    return LinguisticConfig { prestige: 0.65, volatility: 1.31, x0: 0.5 };
  }
}

// Active ODE evaluation context for `math/ode::rk4Step` callback.
let gHumOdeModel: DaeModel = 0 as DaeModel;
let gHumOdeEqIdx: i32* = 0 as i32*;
let gHumOdeStateVars: i32* = 0 as i32*;
let gHumOdeStateCnt: i32 = 0;
let gHumOdeFullX: f64* = 0 as f64*;
let gHumOdeZeroDx: f64* = 0 as f64*;

function humOdeRhs(t: f64, y: f64*, dyOut: f64*): void {
  unsafe {
    for (let i: i32 = 0; i < gHumOdeStateCnt; i += 1) {
      gHumOdeFullX[gHumOdeStateVars[i]] = y[i];
    }
  }
  daeEvalEqRhs(gHumOdeModel, gHumOdeEqIdx, gHumOdeStateCnt, gHumOdeFullX, gHumOdeZeroDx, t, gHumOdeFullX, dyOut);
}

export class QuantitativeTextModel {
  kind: HumanitiesModelKind;
  model: DaeModel;
  paramCnt: i32;
  stateCnt: i32;

  static buildCliodynamics(cfg: CliodynamicsConfig): QuantitativeTextModel {
    let modelName: String = "CliodynamicsModel";
    let m: DaeModel = daeNew(modelName, DAE_KIND_DYNAMIC);
    let sN: String = "N";
    let sS: String = "S";
    let sE: String = "E";
    let sR: String = "r";
    let sK: String = "K";
    let sA: String = "alpha";
    let sB: String = "beta";

    let vN: i32 = daeAddStateVar(m, sN, cfg.n0);
    let vS: i32 = daeAddStateVar(m, sS, cfg.s0);
    let vE: i32 = daeAddStateVar(m, sE, cfg.e0);
    let vR: i32 = daeAddParam(m, sR, cfg.r);
    let vK: i32 = daeAddParam(m, sK, cfg.k if cfg.k > 0.0 else 1.0);
    let vA: i32 = daeAddParam(m, sA, cfg.alpha);
    let vB: i32 = daeAddParam(m, sB, cfg.beta);

    let eN: i32 = daeExprVar(m, vN);
    let eS: i32 = daeExprVar(m, vS);
    let eE: i32 = daeExprVar(m, vE);
    let eR: i32 = daeExprVar(m, vR);
    let eK: i32 = daeExprVar(m, vK);
    let eA: i32 = daeExprVar(m, vA);
    let eB: i32 = daeExprVar(m, vB);
    let one: i32 = daeExprReal(m, 1.0);

    // der(N) = r * N * (1 - N / K) - alpha * E * N
    let oneMinusNK: i32 = daeSub(m, one, daeDiv(m, eN, eK));
    let growth: i32 = daeMul(m, daeMul(m, eR, eN), oneMinusNK);
    let drag: i32 = daeMul(m, daeMul(m, eA, eE), eN);
    daeAddSimpleEq(m, daeExprDerVar(m, vN), daeSub(m, growth, drag));

    // der(S) = beta * N - alpha * E * S
    let tax: i32 = daeMul(m, eB, eN);
    let drain: i32 = daeMul(m, daeMul(m, eA, eE), eS);
    daeAddSimpleEq(m, daeExprDerVar(m, vS), daeSub(m, tax, drain));

    // der(E) = beta * (N / K) * E - alpha * S * E
    let recruit: i32 = daeMul(m, daeMul(m, eB, daeDiv(m, eN, eK)), eE);
    let check: i32 = daeMul(m, daeMul(m, eA, eS), eE);
    daeAddSimpleEq(m, daeExprDerVar(m, vE), daeSub(m, recruit, check));

    let qt: QuantitativeTextModel = 0 as QuantitativeTextModel;
    unsafe {
      qt = alloc(sizeof(QuantitativeTextModel)) as QuantitativeTextModel;
      qt.kind = HumanitiesModelKind.Cliodynamics;
      qt.model = m;
      qt.paramCnt = 4;
      qt.stateCnt = 3;
    }
    return qt;
  }

  static buildHistoricalEpidemic(cfg: EpidemicConfig): QuantitativeTextModel {
    let modelName: String = "HistoricalEpidemicModel";
    let m: DaeModel = daeNew(modelName, DAE_KIND_DYNAMIC);
    let sS: String = "S";
    let sI: String = "I";
    let sR: String = "R";
    let sBeta: String = "beta";
    let sGamma: String = "gamma";
    let sN0: String = "N0";

    let vS: i32 = daeAddStateVar(m, sS, cfg.s0);
    let vI: i32 = daeAddStateVar(m, sI, cfg.i0);
    let vR: i32 = daeAddStateVar(m, sR, cfg.r0);
    let vBeta: i32 = daeAddParam(m, sBeta, cfg.beta);
    let vGamma: i32 = daeAddParam(m, sGamma, cfg.gamma);
    let vN0: i32 = daeAddParam(m, sN0, cfg.n0 if cfg.n0 > 0.0 else 1000.0);

    let eS: i32 = daeExprVar(m, vS);
    let eI: i32 = daeExprVar(m, vI);
    let eBeta: i32 = daeExprVar(m, vBeta);
    let eGamma: i32 = daeExprVar(m, vGamma);
    let eN0: i32 = daeExprVar(m, vN0);

    let infFlux: i32 = daeDiv(m, daeMul(m, daeMul(m, eBeta, eS), eI), eN0);
    let recFlux: i32 = daeMul(m, eGamma, eI);

    daeAddSimpleEq(m, daeExprDerVar(m, vS), daeExprNeg(m, infFlux));
    daeAddSimpleEq(m, daeExprDerVar(m, vI), daeSub(m, infFlux, recFlux));
    daeAddSimpleEq(m, daeExprDerVar(m, vR), recFlux);

    let qt: QuantitativeTextModel = 0 as QuantitativeTextModel;
    unsafe {
      qt = alloc(sizeof(QuantitativeTextModel)) as QuantitativeTextModel;
      qt.kind = HumanitiesModelKind.HistoricalEpidemic;
      qt.model = m;
      qt.paramCnt = 3;
      qt.stateCnt = 3;
    }
    return qt;
  }

  static buildLinguisticCompetition(cfg: LinguisticConfig): QuantitativeTextModel {
    let modelName: String = "LinguisticCompetitionModel";
    let m: DaeModel = daeNew(modelName, DAE_KIND_DYNAMIC);
    let sX: String = "x";
    let sS: String = "s";
    let sA: String = "a";

    let x0: f64 = clampF64Hum(cfg.x0, 0.0, 1.0);
    let sVal: f64 = clampF64Hum(cfg.prestige, 0.0, 1.0);
    let vX: i32 = daeAddStateVar(m, sX, x0);
    let vS: i32 = daeAddParam(m, sS, sVal);
    let vA: i32 = daeAddParam(m, sA, cfg.volatility);

    let eX: i32 = daeExprVar(m, vX);
    let eS: i32 = daeExprVar(m, vS);
    let eA: i32 = daeExprVar(m, vA);
    let one: i32 = daeExprReal(m, 1.0);
    let oneMinusX: i32 = daeSub(m, one, eX);
    let oneMinusS: i32 = daeSub(m, one, eS);

    let gainA: i32 = daeMul(m, daeMul(m, oneMinusX, eS), daePow(m, eX, eA));
    let lossA: i32 = daeMul(m, daeMul(m, eX, oneMinusS), daePow(m, oneMinusX, eA));
    daeAddSimpleEq(m, daeExprDerVar(m, vX), daeSub(m, gainA, lossA));

    let qt: QuantitativeTextModel = 0 as QuantitativeTextModel;
    unsafe {
      qt = alloc(sizeof(QuantitativeTextModel)) as QuantitativeTextModel;
      qt.kind = HumanitiesModelKind.LinguisticCompetition;
      qt.model = m;
      qt.paramCnt = 2;
      qt.stateCnt = 1;
    }
    return qt;
  }

  // Integrates the explicit ODE system stored in `this.model` using `math/ode::rk4Step`
  // and `dae::dae-model::daeEvalEqRhs`. Writes trajectory rows `outStates[s * stateCnt + i]`.
  // Returns `stateCnt` on success, `-1` on invalid arguments.
  @alloc(ManualScratch)
  simulate(tEnd: f64, steps: i32, outStates: f64*): i32 {
    if (steps <= 0 || tEnd <= 0.0 || (outStates as usize) == 0) return -1;
    let m: DaeModel = this.model;
    let nState: i32 = this.stateCnt;
    let nVars: i32 = m.varCount;
    if (nState <= 0 || m.eqCount < nState) return -1;

    let savedPos: usize = scratchMark();
    unsafe {
      let fullX: f64* = scratchAlloc((nVars as usize) * 8usize) as f64*;
      let zeroDx: f64* = scratchAlloc((nVars as usize) * 8usize) as f64*;
      let yState: f64* = scratchAlloc((nState as usize) * 8usize) as f64*;
      let rkWork: f64* = scratchAlloc(((5 * nState) as usize) * 8usize) as f64*;
      let eqIdx: i32* = scratchAlloc((nState as usize) * 4usize) as i32*;
      let stateVars: i32* = scratchAlloc((nState as usize) * 4usize) as i32*;

      daeLoadStartVector(m, fullX);
      for (let i: i32 = 0; i < nVars; i += 1) zeroDx[i] = 0.0;
      let sFound: i32 = 0;
      for (let i: i32 = 0; i < nVars && sFound < nState; i += 1) {
        if ((m.varFlags[i] & DAE_VFLAG_STATE) != 0) {
          stateVars[sFound] = i;
          yState[sFound] = fullX[i];
          sFound += 1;
        }
      }
      for (let i: i32 = 0; i < nState; i += 1) eqIdx[i] = i;

      gHumOdeModel = m;
      gHumOdeEqIdx = eqIdx;
      gHumOdeStateVars = stateVars;
      gHumOdeStateCnt = nState;
      gHumOdeFullX = fullX;
      gHumOdeZeroDx = zeroDx;

      let dt: f64 = tEnd / (steps as f64);
      let t: f64 = 0.0;
      for (let s: i32 = 0; s < steps; s += 1) {
        rk4Step(humOdeRhs, t, dt, yState, yState, rkWork, nState as isize);
        t += dt;
        let rowBase: i32 = s * nState;
        for (let i: i32 = 0; i < nState; i += 1) {
          outStates[rowBase + i] = yState[i];
        }
      }
      for (let i: i32 = 0; i < nState; i += 1) {
        m.varStart[stateVars[i]] = yState[i];
      }
    }
    scratchReset(savedPos);
    return nState;
  }

  varCount(): i32 { return this.model.varCount; }
  eqCount(): i32 { return this.model.eqCount; }
  paramCount(): i32 { return this.paramCnt; }
  stateCount(): i32 { return this.stateCnt; }
  dae(): DaeModel { return this.model; }
}

// ============================================================================
// 3. HumanitiesCoordinator (Nelson-Oppen 5-Oracle Bridge)
// ============================================================================

export class HumanitiesCoordinator {
  interner: HumStringInterner;

  maxEntities: i32;
  entSpanStart: i32*;
  entSpanEnd: i32*;
  entHasSpan: u8*;
  ufParent: i32*;

  diffA: i32*;
  diffB: i32*;
  diffCount: i32;

  subClsA: i32*;
  subClsB: i32*;
  subClsCount: i32;

  disjA: i32*;
  disjB: i32*;
  disjCount: i32;

  instEnt: i32*;
  instCls: i32*;
  instCount: i32;

  beforeA: i32*;
  beforeB: i32*;
  beforeCount: i32;

  duringInner: i32*;
  duringOuter: i32*;
  duringCount: i32;

  lifePerson: i32*;
  lifeEvent: i32*;
  lifeCount: i32;

  stratUpper: i32*;
  stratLower: i32*;
  stratCount: i32;

  stemmaParent: i32*;
  stemmaChild: i32*;
  stemmaCount: i32;
  apparatusViol: bool;

  musicViol: bool;

  lastStatus: HumanitiesSatStatus;
  lastConflict: HumanitiesConflictKind;
  lastIterations: i32;
  lastSharedEqs: i32;

  static create(maxEntities: i32): HumanitiesCoordinator {
    let n: i32 = maxEntities if maxEntities > 16 else 128;
    let cCap: i32 = 128;
    let hc: HumanitiesCoordinator = 0 as HumanitiesCoordinator;
    unsafe {
      hc = alloc(sizeof(HumanitiesCoordinator)) as HumanitiesCoordinator;
      hc.interner = HumStringInterner.create(128, 4096);
      hc.maxEntities = n;

      hc.entSpanStart = alloc((n as usize) * 4usize) as i32*;
      hc.entSpanEnd = alloc((n as usize) * 4usize) as i32*;
      hc.entHasSpan = alloc(n as usize) as u8*;
      hc.ufParent = alloc((n as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < n; i += 1) {
        hc.entSpanStart[i] = -1000000;
        hc.entSpanEnd[i] = 1000000;
        hc.entHasSpan[i] = 0u8;
        hc.ufParent[i] = i;
      }

      hc.diffA = alloc((cCap as usize) * 4usize) as i32*;
      hc.diffB = alloc((cCap as usize) * 4usize) as i32*;
      hc.diffCount = 0;

      hc.subClsA = alloc((cCap as usize) * 4usize) as i32*;
      hc.subClsB = alloc((cCap as usize) * 4usize) as i32*;
      hc.subClsCount = 0;

      hc.disjA = alloc((cCap as usize) * 4usize) as i32*;
      hc.disjB = alloc((cCap as usize) * 4usize) as i32*;
      hc.disjCount = 0;

      hc.instEnt = alloc((cCap as usize) * 4usize) as i32*;
      hc.instCls = alloc((cCap as usize) * 4usize) as i32*;
      hc.instCount = 0;

      hc.beforeA = alloc((cCap as usize) * 4usize) as i32*;
      hc.beforeB = alloc((cCap as usize) * 4usize) as i32*;
      hc.beforeCount = 0;

      hc.duringInner = alloc((cCap as usize) * 4usize) as i32*;
      hc.duringOuter = alloc((cCap as usize) * 4usize) as i32*;
      hc.duringCount = 0;

      hc.lifePerson = alloc((cCap as usize) * 4usize) as i32*;
      hc.lifeEvent = alloc((cCap as usize) * 4usize) as i32*;
      hc.lifeCount = 0;

      hc.stratUpper = alloc((cCap as usize) * 4usize) as i32*;
      hc.stratLower = alloc((cCap as usize) * 4usize) as i32*;
      hc.stratCount = 0;

      hc.stemmaParent = alloc((cCap as usize) * 4usize) as i32*;
      hc.stemmaChild = alloc((cCap as usize) * 4usize) as i32*;
      hc.stemmaCount = 0;
      hc.apparatusViol = false;
      hc.musicViol = false;

      hc.lastStatus = HumanitiesSatStatus.Sat;
      hc.lastConflict = HumanitiesConflictKind.None;
      hc.lastIterations = 0;
      hc.lastSharedEqs = 0;
    }
    return hc;
  }

  internSym(p: usize, len: i32): EntityNodeId {
    let id: i32 = this.interner.intern(p, len);
    if (id >= this.maxEntities) return (-1) as EntityNodeId;
    return id as EntityNodeId;
  }

  addSubClass(subCls: EntityNodeId, superCls: EntityNodeId): void {
    if (this.subClsCount >= 128) return;
    unsafe {
      let i: i32 = this.subClsCount;
      this.subClsA[i] = subCls as i32;
      this.subClsB[i] = superCls as i32;
      this.subClsCount = i + 1;
    }
  }

  addDisjoint(clsA: EntityNodeId, clsB: EntityNodeId): void {
    if (this.disjCount >= 128) return;
    unsafe {
      let i: i32 = this.disjCount;
      this.disjA[i] = clsA as i32;
      this.disjB[i] = clsB as i32;
      this.disjCount = i + 1;
    }
  }

  assertInstanceOf(ent: EntityNodeId, cls: EntityNodeId): void {
    if (this.instCount >= 128) return;
    unsafe {
      let i: i32 = this.instCount;
      this.instEnt[i] = ent as i32;
      this.instCls[i] = cls as i32;
      this.instCount = i + 1;
    }
  }

  assertSameIndividual(a: EntityNodeId, b: EntityNodeId): void {
    unsafe {
      let ra: i32 = hcUfFind(this.ufParent, a as i32);
      let rb: i32 = hcUfFind(this.ufParent, b as i32);
      if (ra != rb && ra >= 0 && rb >= 0) {
        this.ufParent[rb] = ra;
        this.lastSharedEqs = this.lastSharedEqs + 1;
      }
    }
  }

  assertDifferentIndividuals(a: EntityNodeId, b: EntityNodeId): void {
    if (this.diffCount >= 128) return;
    unsafe {
      let i: i32 = this.diffCount;
      this.diffA[i] = a as i32;
      this.diffB[i] = b as i32;
      this.diffCount = i + 1;
    }
  }

  assertEntitySpan(ent: EntityNodeId, startYear: i32, endYear: i32): void {
    let id: i32 = ent as i32;
    if (id < 0 || id >= this.maxEntities) return;
    unsafe {
      if (this.entHasSpan[id] != 0u8) {
        if (startYear > this.entSpanStart[id]) this.entSpanStart[id] = startYear;
        if (endYear < this.entSpanEnd[id]) this.entSpanEnd[id] = endYear;
      } else {
        this.entSpanStart[id] = startYear;
        this.entSpanEnd[id] = endYear;
        this.entHasSpan[id] = 1u8;
      }
    }
  }

  assertBefore(a: EntityNodeId, b: EntityNodeId): void {
    if (this.beforeCount >= 128) return;
    unsafe {
      let i: i32 = this.beforeCount;
      this.beforeA[i] = a as i32;
      this.beforeB[i] = b as i32;
      this.beforeCount = i + 1;
    }
  }

  assertDuring(inner: EntityNodeId, outer: EntityNodeId): void {
    if (this.duringCount >= 128) return;
    unsafe {
      let i: i32 = this.duringCount;
      this.duringInner[i] = inner as i32;
      this.duringOuter[i] = outer as i32;
      this.duringCount = i + 1;
    }
  }

  assertWithinLifespan(person: EntityNodeId, event: EntityNodeId): void {
    if (this.lifeCount >= 128) return;
    unsafe {
      let i: i32 = this.lifeCount;
      this.lifePerson[i] = person as i32;
      this.lifeEvent[i] = event as i32;
      this.lifeCount = i + 1;
    }
  }

  assertStratigraphicAbove(upperUnit: EntityNodeId, lowerUnit: EntityNodeId): void {
    if (this.stratCount >= 128) return;
    unsafe {
      let i: i32 = this.stratCount;
      this.stratUpper[i] = upperUnit as i32;
      this.stratLower[i] = lowerUnit as i32;
      this.stratCount = i + 1;
    }
  }

  assertStemmaParent(parentMs: EntityNodeId, childMs: EntityNodeId): void {
    if (this.stemmaCount >= 128) return;
    unsafe {
      let i: i32 = this.stemmaCount;
      this.stemmaParent[i] = parentMs as i32;
      this.stemmaChild[i] = childMs as i32;
      this.stemmaCount = i + 1;
    }
  }

  assertApparatusSpan(startOff: i32, endOff: i32, textLen: i32): void {
    if (startOff < 0 || startOff > endOff || endOff > textLen) this.apparatusViol = true;
  }

  assertMeasureDuration(numSum: i32, denSum: i32, expNum: i32, expDen: i32): void {
    if (denSum <= 0 || expDen <= 0 || (numSum * expDen) != (expNum * denSum)) this.musicViol = true;
  }

  checkSat(): HumanitiesSatStatus {
    this.lastConflict = HumanitiesConflictKind.None;
    this.lastIterations = 1;

    unsafe {
      // 1. Identity conflicts
      for (let i: i32 = 0; i < this.diffCount; i += 1) {
        if (hcUfFind(this.ufParent, this.diffA[i]) == hcUfFind(this.ufParent, this.diffB[i])) {
          this.lastConflict = HumanitiesConflictKind.IdentityConflict;
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
      }

      // 2. Ontology Disjoint Class violation
      for (let i: i32 = 0; i < this.instCount; i += 1) {
        let entI: i32 = hcUfFind(this.ufParent, this.instEnt[i]);
        let clsI: i32 = this.instCls[i];
        for (let j: i32 = i; j < this.instCount; j += 1) {
          let entJ: i32 = hcUfFind(this.ufParent, this.instEnt[j]);
          if (entI != entJ) continue;
          if (hcClassesDisjoint(this, clsI, this.instCls[j])) {
            this.lastConflict = HumanitiesConflictKind.DisjointClassViolation;
            this.lastStatus = HumanitiesSatStatus.Unsat;
            return this.lastStatus;
          }
        }
      }
    }

    // 3. Nelson-Oppen Chronology Span Fixpoint Propagation
    let savedPos: usize = arenaMark();
    unsafe {
      let lo: i32* = alloc((this.maxEntities as usize) * 4usize) as i32*;
      let hi: i32* = alloc((this.maxEntities as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < this.maxEntities; i += 1) {
        lo[i] = this.entSpanStart[i];
        hi[i] = this.entSpanEnd[i];
      }
      for (let i: i32 = 0; i < this.maxEntities; i += 1) {
        let r: i32 = hcUfFind(this.ufParent, i);
        if (r != i && this.entHasSpan[i] != 0u8) {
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
          if (lo[a] > lo[b]) { lo[b] = lo[a]; changed = true; }
          if (hi[b] < hi[a]) { hi[a] = hi[b]; changed = true; }
        }
      }
      this.lastIterations = iter;

      for (let i: i32 = 0; i < this.maxEntities; i += 1) {
        let r: i32 = hcUfFind(this.ufParent, i);
        if (lo[r] > hi[r]) {
          this.lastConflict = HumanitiesConflictKind.LifespanViolation if this.lifeCount > 0 else HumanitiesConflictKind.TemporalOrderingCycle;
          arenaReset(savedPos);
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
      }
      for (let i: i32 = 0; i < this.beforeCount; i += 1) {
        let a: i32 = hcUfFind(this.ufParent, this.beforeA[i]);
        let b: i32 = hcUfFind(this.ufParent, this.beforeB[i]);
        if (this.entHasSpan[a] != 0u8 && this.entHasSpan[b] != 0u8 && this.entSpanStart[a] > this.entSpanEnd[b]) {
          this.lastConflict = HumanitiesConflictKind.TemporalOrderingCycle;
          arenaReset(savedPos);
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
      }

      // 4. Stratigraphy (Harris Matrix)
      for (let i: i32 = 0; i < this.stratCount; i += 1) {
        let u: i32 = this.stratUpper[i];
        let l: i32 = this.stratLower[i];
        if (u == l || (this.entHasSpan[u] != 0u8 && this.entHasSpan[l] != 0u8 && lo[u] < hi[l] && hi[u] < lo[l])) {
          this.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
          arenaReset(savedPos);
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
        for (let j: i32 = 0; j < this.stratCount; j += 1) {
          if (this.stratUpper[j] == l && this.stratLower[j] == u) {
            this.lastConflict = HumanitiesConflictKind.StratigraphicInversion;
            arenaReset(savedPos);
            this.lastStatus = HumanitiesSatStatus.Unsat;
            return this.lastStatus;
          }
        }
      }

      // 5. Textual Criticism & Music Theory
      if (this.apparatusViol) {
        this.lastConflict = HumanitiesConflictKind.ApparatusBoundsViolation;
        arenaReset(savedPos);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
      for (let i: i32 = 0; i < this.stemmaCount; i += 1) {
        if (this.stemmaParent[i] == this.stemmaChild[i]) {
          this.lastConflict = HumanitiesConflictKind.ApparatusBoundsViolation;
          arenaReset(savedPos);
          this.lastStatus = HumanitiesSatStatus.Unsat;
          return this.lastStatus;
        }
      }
      if (this.musicViol) {
        this.lastConflict = HumanitiesConflictKind.MeasureDurationMismatch;
        arenaReset(savedPos);
        this.lastStatus = HumanitiesSatStatus.Unsat;
        return this.lastStatus;
      }
    }

    arenaReset(savedPos);
    this.lastStatus = HumanitiesSatStatus.Sat;
    return this.lastStatus;
  }

  conflictKind(): HumanitiesConflictKind { return this.lastConflict; }
  iterations(): i32 { return this.lastIterations; }
  sharedEqualityCount(): i32 { return this.lastSharedEqs; }
}

function hcUfFind(parent: i32*, x: i32): i32 {
  if (x < 0) return -1;
  unsafe {
    let r: i32 = x;
    while (parent[r] != r) r = parent[r];
    return r;
  }
}

function hcIsSubClass(hc: HumanitiesCoordinator, sub: i32, sup: i32): bool {
  if (sub == sup) return true;
  unsafe {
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
  }
  return false;
}

function hcClassesDisjoint(hc: HumanitiesCoordinator, clsA: i32, clsB: i32): bool {
  unsafe {
    for (let i: i32 = 0; i < hc.disjCount; i += 1) {
      let dA: i32 = hc.disjA[i];
      let dB: i32 = hc.disjB[i];
      if ((hcIsSubClass(hc, clsA, dA) && hcIsSubClass(hc, clsB, dB)) ||
          (hcIsSubClass(hc, clsA, dB) && hcIsSubClass(hc, clsB, dA))) {
        return true;
      }
    }
  }
  return false;
}

// ============================================================================
// 4. WasmCosimMaster (Jacobi & Gauss-Seidel FMI Co-Simulation Master)
// ============================================================================

export class WasmCosimMaster {
  method: CosimMethod;
  maxIterations: i32;
  tolerance: f64;
  relaxation: f64;

  partCount: i32;
  partCap: i32;
  partFmiVer: i32*;
  partStepRatio: i32*;
  partVarOffset: i32*;
  partVarCount: i32*;
  partDecayRate: f64*;
  partInputGain: f64*;

  totalVars: i32;
  varCap: i32;
  varVals: f64*;
  varPrevVals: f64*;

  cplCount: i32;
  cplCap: i32;
  cplSrcPart: i32*;
  cplSrcVr: i32*;
  cplDstPart: i32*;
  cplDstVr: i32*;
  cplScale: f64*;
  cplOffset: f64*;

  lastIters: i32;
  lastDelta: f64;

  static create(method: CosimMethod, maxIterations: i32, tolerance: f64, relaxation: f64): WasmCosimMaster {
    let pCap: i32 = 32;
    let vCap: i32 = 256;
    let cCap: i32 = 64;
    let m: WasmCosimMaster = 0 as WasmCosimMaster;
    unsafe {
      m = alloc(sizeof(WasmCosimMaster)) as WasmCosimMaster;
      m.method = method;
      m.maxIterations = maxIterations if maxIterations > 0 else 10;
      m.tolerance = tolerance if tolerance > 0.0 else 1.0e-6;
      m.relaxation = clampF64Hum(relaxation if relaxation > 0.0 else 1.0, 0.01, 1.0);

      m.partCount = 0; m.partCap = pCap;
      m.partFmiVer = alloc((pCap as usize) * 4usize) as i32*;
      m.partStepRatio = alloc((pCap as usize) * 4usize) as i32*;
      m.partVarOffset = alloc((pCap as usize) * 4usize) as i32*;
      m.partVarCount = alloc((pCap as usize) * 4usize) as i32*;
      m.partDecayRate = alloc((pCap as usize) * 8usize) as f64*;
      m.partInputGain = alloc((pCap as usize) * 8usize) as f64*;

      m.totalVars = 0; m.varCap = vCap;
      m.varVals = alloc((vCap as usize) * 8usize) as f64*;
      m.varPrevVals = alloc((vCap as usize) * 8usize) as f64*;
      for (let i: i32 = 0; i < vCap; i += 1) {
        m.varVals[i] = 0.0;
        m.varPrevVals[i] = 0.0;
      }

      m.cplCount = 0; m.cplCap = cCap;
      m.cplSrcPart = alloc((cCap as usize) * 4usize) as i32*;
      m.cplSrcVr = alloc((cCap as usize) * 4usize) as i32*;
      m.cplDstPart = alloc((cCap as usize) * 4usize) as i32*;
      m.cplDstVr = alloc((cCap as usize) * 4usize) as i32*;
      m.cplScale = alloc((cCap as usize) * 8usize) as f64*;
      m.cplOffset = alloc((cCap as usize) * 8usize) as f64*;

      m.lastIters = 0;
      m.lastDelta = 0.0;
    }
    return m;
  }

  addParticipant(fmiVersion: i32, numVars: i32, stepRatio: i32): ParticipantId {
    let idx: i32 = this.partCount;
    let nv: i32 = numVars if numVars > 0 else 2;
    if (idx >= this.partCap || this.totalVars + nv > this.varCap) return (-1) as ParticipantId;
    unsafe {
      this.partFmiVer[idx] = 3 if fmiVersion == 3 else 2;
      this.partStepRatio[idx] = stepRatio if stepRatio > 0 else 1;
      this.partVarOffset[idx] = this.totalVars;
      this.partVarCount[idx] = nv;
      this.partDecayRate[idx] = 0.0;
      this.partInputGain[idx] = 0.0;
    }
    this.totalVars = this.totalVars + nv;
    this.partCount = idx + 1;
    return idx as ParticipantId;
  }

  setParticipantDynamics(pid: ParticipantId, decayRate: f64, inputGain: f64): void {
    let p: i32 = pid as i32;
    if (p < 0 || p >= this.partCount) return;
    unsafe {
      this.partDecayRate[p] = decayRate;
      this.partInputGain[p] = inputGain;
    }
  }

  setVar(pid: ParticipantId, vr: i32, val: f64): void {
    let p: i32 = pid as i32;
    if (p < 0 || p >= this.partCount) return;
    unsafe {
      if (vr < 0 || vr >= this.partVarCount[p]) return;
      let slot: i32 = this.partVarOffset[p] + vr;
      this.varVals[slot] = val;
      this.varPrevVals[slot] = val;
    }
  }

  getVar(pid: ParticipantId, vr: i32): f64 {
    let p: i32 = pid as i32;
    if (p < 0 || p >= this.partCount) return 0.0;
    unsafe {
      if (vr < 0 || vr >= this.partVarCount[p]) return 0.0;
      return this.varVals[this.partVarOffset[p] + vr];
    }
  }

  addCoupling(srcPid: ParticipantId, srcVr: i32, dstPid: ParticipantId, dstVr: i32, scale: f64, offset: f64): i32 {
    let idx: i32 = this.cplCount;
    if (idx >= this.cplCap) return -1;
    unsafe {
      this.cplSrcPart[idx] = srcPid as i32;
      this.cplSrcVr[idx] = srcVr;
      this.cplDstPart[idx] = dstPid as i32;
      this.cplDstVr[idx] = dstVr;
      this.cplScale[idx] = scale;
      this.cplOffset[idx] = offset;
    }
    this.cplCount = idx + 1;
    return idx;
  }

  propagateCouplings(): f64 { return cosimPropagateKernel(this); }
  step(stepSize: f64): i32 { return cosimStepKernel(this, stepSize); }
  participantCount(): i32 { return this.partCount; }
  couplingCount(): i32 { return this.cplCount; }
  lastIterations(): i32 { return this.lastIters; }
  lastMaxDelta(): f64 { return this.lastDelta; }
}

function cosimPropagateKernel(m: WasmCosimMaster): f64 {
  let maxDelta: f64 = 0.0;
  let omega: f64 = m.relaxation;
  unsafe {
    for (let i: i32 = 0; i < m.cplCount; i += 1) {
      let sp: i32 = m.cplSrcPart[i];
      let dp: i32 = m.cplDstPart[i];
      let sSlot: i32 = m.partVarOffset[sp] + m.cplSrcVr[i];
      let dSlot: i32 = m.partVarOffset[dp] + m.cplDstVr[i];
      let srcVal: f64 = m.varPrevVals[sSlot] if m.method == CosimMethod.Jacobi else m.varVals[sSlot];
      let target: f64 = srcVal * m.cplScale[i] + m.cplOffset[i];
      let oldVal: f64 = m.varVals[dSlot];
      let nextVal: f64 = oldVal + omega * (target - oldVal);
      let d: f64 = abs(nextVal - oldVal);
      if (d > maxDelta) maxDelta = d;
      m.varVals[dSlot] = nextVal;
    }
  }
  m.lastDelta = maxDelta;
  return maxDelta;
}

@alloc(ManualScratch)
function cosimStepKernel(m: WasmCosimMaster, stepSize: f64): i32 {
  let nVars: i32 = m.totalVars;
  let savedPos: usize = scratchMark();
  let iters: i32 = 0;
  unsafe {
    let startCap: i32 = nVars if nVars > 0 else 1;
    let startState: f64* = scratchAlloc((startCap as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < nVars; i += 1) {
      startState[i] = m.varVals[i];
      m.varPrevVals[i] = m.varVals[i];
    }

    let maxIter: i32 = 1 if m.method == CosimMethod.Jacobi else m.maxIterations;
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
              let diff: f64 = abs(nextVal - oldVal);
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
  }
  scratchReset(savedPos);
  m.lastIters = iters;
  return iters;
}

function cosimAdvanceParticipant(m: WasmCosimMaster, p: i32, dt: f64): void {
  unsafe {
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
      let k1: f64 = -rate * x + gain * u;
      let xMid: f64 = x + 0.5 * subDt * k1;
      let k2: f64 = -rate * xMid + gain * u;
      x = x + subDt * k2;
    }
    m.varVals[off] = x;
  }
}

// ============================================================================
// 5. MultiphysicsPortCoupler (1D-3D Conservative Interface Coupling)
// ============================================================================

export class MultiphysicsPortCoupler {
  bindCount: i32;
  bindCap: i32;
  roles: i32*;
  axisX: f64*;
  axisY: f64*;
  axisZ: f64*;
  areaM2: f64*;
  fluidDensity: f64*;
  effectiveRadiusM: f64*;
  nominalRonOhm: f64*;
  dieTempCoeff: f64*;
  refTempDegC: f64*;
  heatCapJPerK: f64*;
  thermalResKPerW: f64*;

  oneDMassFlow: f64*;
  oneDPressure: f64*;
  oneDForce: f64*;
  oneDOmega: f64*;
  oneDPowerLoss: f64*;

  contMassFlow: f64*;
  contPressure: f64*;
  contDispProj: f64*;
  contTorqueNm: f64*;
  has1D: u8*;
  hasCont: u8*;

  etHeatFlux: f64*;
  etDieTemp: f64*;
  etUpdatedRon: f64*;
  etIntElecJ: f64*;
  etIntContJ: f64*;

  lastConservative: bool;
  lastMassImbalance: f64;
  lastPressureDelta: f64;
  lastEtImbalanceJ: f64;
  lastEtRelDrift: f64;

  static create(): MultiphysicsPortCoupler {
    let cap: i32 = 32;
    let c: MultiphysicsPortCoupler = 0 as MultiphysicsPortCoupler;
    unsafe {
      c = alloc(sizeof(MultiphysicsPortCoupler)) as MultiphysicsPortCoupler;
      c.bindCount = 0; c.bindCap = cap;
      c.roles = alloc((cap as usize) * 4usize) as i32*;
      c.axisX = alloc((cap as usize) * 8usize) as f64*;
      c.axisY = alloc((cap as usize) * 8usize) as f64*;
      c.axisZ = alloc((cap as usize) * 8usize) as f64*;
      c.areaM2 = alloc((cap as usize) * 8usize) as f64*;
      c.fluidDensity = alloc((cap as usize) * 8usize) as f64*;
      c.effectiveRadiusM = alloc((cap as usize) * 8usize) as f64*;
      c.nominalRonOhm = alloc((cap as usize) * 8usize) as f64*;
      c.dieTempCoeff = alloc((cap as usize) * 8usize) as f64*;
      c.refTempDegC = alloc((cap as usize) * 8usize) as f64*;
      c.heatCapJPerK = alloc((cap as usize) * 8usize) as f64*;
      c.thermalResKPerW = alloc((cap as usize) * 8usize) as f64*;

      c.oneDMassFlow = alloc((cap as usize) * 8usize) as f64*;
      c.oneDPressure = alloc((cap as usize) * 8usize) as f64*;
      c.oneDForce = alloc((cap as usize) * 8usize) as f64*;
      c.oneDOmega = alloc((cap as usize) * 8usize) as f64*;
      c.oneDPowerLoss = alloc((cap as usize) * 8usize) as f64*;

      c.contMassFlow = alloc((cap as usize) * 8usize) as f64*;
      c.contPressure = alloc((cap as usize) * 8usize) as f64*;
      c.contDispProj = alloc((cap as usize) * 8usize) as f64*;
      c.contTorqueNm = alloc((cap as usize) * 8usize) as f64*;
      c.has1D = alloc(cap as usize) as u8*;
      c.hasCont = alloc(cap as usize) as u8*;

      c.etHeatFlux = alloc((cap as usize) * 8usize) as f64*;
      c.etDieTemp = alloc((cap as usize) * 8usize) as f64*;
      c.etUpdatedRon = alloc((cap as usize) * 8usize) as f64*;
      c.etIntElecJ = alloc((cap as usize) * 8usize) as f64*;
      c.etIntContJ = alloc((cap as usize) * 8usize) as f64*;

      c.lastConservative = true;
      c.lastMassImbalance = 0.0;
      c.lastPressureDelta = 0.0;
      c.lastEtImbalanceJ = 0.0;
      c.lastEtRelDrift = 0.0;
    }
    return c;
  }

  registerBinding(
    role: PortCouplingRole,
    ax: f64,
    ay: f64,
    az: f64,
    areaM2: f64,
    fluidDensity: f64,
    effectiveRadiusM: f64
  ): PortBindingId {
    let idx: i32 = this.bindCount;
    if (idx >= this.bindCap) return (-1) as PortBindingId;
    unsafe {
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
      this.has1D[idx] = 0u8;
      this.hasCont[idx] = 0u8;

      this.etHeatFlux[idx] = 0.0;
      this.etDieTemp[idx] = 25.0;
      this.etUpdatedRon[idx] = 1.5e-3;
      this.etIntElecJ[idx] = 0.0;
      this.etIntContJ[idx] = 0.0;
    }
    this.bindCount = idx + 1;
    return idx as PortBindingId;
  }

  configureElectroThermal(
    bid: PortBindingId,
    nomRon: f64,
    alphaT: f64,
    tRefDegC: f64,
    cTh: f64,
    rTh: f64
  ): void {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return;
    unsafe {
      this.nominalRonOhm[i] = nomRon;
      this.dieTempCoeff[i] = alphaT;
      this.refTempDegC[i] = tRefDegC;
      this.heatCapJPerK[i] = cTh if cTh > 1.0e-3 else 40.0;
      this.thermalResKPerW[i] = rTh if rTh > 1.0e-5 else 0.05;
      this.etDieTemp[i] = tRefDegC;
      this.etUpdatedRon[i] = nomRon;
    }
  }

  sync1DToContinuum(bid: PortBindingId, valA: f64, valB: f64, dt: f64): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return 0.0;
    unsafe {
      this.has1D[i] = 1u8;
      let role: i32 = this.roles[i];
      if (role == (PortCouplingRole.FluidPort as i32)) {
        this.oneDMassFlow[i] = valA;
        this.oneDPressure[i] = valB;
        return valA / (this.fluidDensity[i] * this.areaM2[i]);
      }
      if (role == (PortCouplingRole.MechanicalFlange as i32)) {
        this.oneDForce[i] = valA;
        return valA;
      }
      if (role == (PortCouplingRole.ElectricalEmtPort as i32)) {
        this.oneDOmega[i] = valA;
        return valA * this.effectiveRadiusM[i];
      }
      if (role == (PortCouplingRole.ElectroThermalDiePort as i32)) {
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
      }
      return valA;
    }
  }

  syncContinuumTo1D(bid: PortBindingId, v0: f64, v1: f64, v2: f64): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return 0.0;
    unsafe {
      this.hasCont[i] = 1u8;
      let role: i32 = this.roles[i];
      if (role == (PortCouplingRole.FluidPort as i32)) {
        this.contPressure[i] = v0;
        this.contMassFlow[i] = v1;
        return v0;
      }
      if (role == (PortCouplingRole.MechanicalFlange as i32)) {
        let proj: f64 = v0 * this.axisX[i] + v1 * this.axisY[i] + v2 * this.axisZ[i];
        this.contDispProj[i] = proj;
        return proj;
      }
      if (role == (PortCouplingRole.ElectricalEmtPort as i32)) {
        let fProj: f64 = v0 * this.axisX[i] + v1 * this.axisY[i] + v2 * this.axisZ[i];
        let torque: f64 = this.effectiveRadiusM[i] * fProj;
        this.contTorqueNm[i] = torque;
        return torque;
      }
      if (role == (PortCouplingRole.ElectroThermalDiePort as i32)) {
        if (isFinite(v0) && v0 > -273.15) {
          this.etDieTemp[i] = v0;
          this.etUpdatedRon[i] = this.nominalRonOhm[i] * (1.0 + this.dieTempCoeff[i] * (v0 - this.refTempDegC[i]));
        }
        return this.etUpdatedRon[i];
      }
      return v0;
    }
  }

  verifyConservation(massTol: f64, pressureTol: f64): bool {
    let maxMass: f64 = 0.0;
    let maxPres: f64 = 0.0;
    let maxEtJ: f64 = 0.0;
    let maxEtRel: f64 = 0.0;

    unsafe {
      for (let i: i32 = 0; i < this.bindCount; i += 1) {
        let role: i32 = this.roles[i];
        if (role == (PortCouplingRole.FluidPort as i32) && this.has1D[i] != 0u8 && this.hasCont[i] != 0u8) {
          let imb: f64 = abs(this.oneDMassFlow[i] + this.contMassFlow[i]);
          let pd: f64 = abs(this.oneDPressure[i] - this.contPressure[i]);
          if (imb > maxMass) maxMass = imb;
          if (pd > maxPres) maxPres = pd;
        } else if (role == (PortCouplingRole.ElectroThermalDiePort as i32)) {
          let imbJ: f64 = abs(this.etIntElecJ[i] - this.etIntContJ[i]);
          let denom: f64 = max(1.0e-12, abs(this.etIntElecJ[i]));
          let rel: f64 = imbJ / denom;
          if (imbJ > maxEtJ) maxEtJ = imbJ;
          if (rel > maxEtRel) maxEtRel = rel;
        }
      }
    }

    this.lastMassImbalance = maxMass;
    this.lastPressureDelta = maxPres;
    this.lastEtImbalanceJ = maxEtJ;
    this.lastEtRelDrift = maxEtRel;
    let okMass: bool = massTol <= 0.0 || maxMass <= massTol;
    let okPres: bool = pressureTol <= 0.0 || maxPres <= pressureTol;
    this.lastConservative = okMass && okPres && maxEtRel < 1.0e-6;
    return this.lastConservative;
  }

  isConservative(): bool { return this.lastConservative; }
  massFluxImbalance(): f64 { return this.lastMassImbalance; }
  pressureDelta(): f64 { return this.lastPressureDelta; }
  electroThermalRelDrift(): f64 { return this.lastEtRelDrift; }
  getDieTemp(bid: PortBindingId): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return 0.0;
    unsafe { return this.etDieTemp[i]; }
  }
  getUpdatedRon(bid: PortBindingId): f64 {
    let i: i32 = bid as i32;
    if (i < 0 || i >= this.bindCount) return 0.0;
    unsafe { return this.etUpdatedRon[i]; }
  }
}

// ============================================================================
// 6. LiveCosimOrchestrator (1D-3D FSI Master with Aitken Dynamic Relaxation)
// ============================================================================

export class LiveCosimOrchestrator {
  macroDt: f64;
  lbmSubSteps: i32;
  mass: f64;
  stiffness: f64;
  baseDamping: f64;

  useAitken: bool;
  aitkenOmegaVal: f64;
  aitkenMinOmega: f64;
  aitkenMaxOmega: f64;
  prevResidual: f64;
  relaxedDisp: f64;
  prevStructDisp: f64;
  stepIndex: i32;

  curTime: f64;
  pos: f64;
  vel: f64;
  accel: f64;
  lastThrust: f64;
  lastDrag: f64;
  structCompliance: f64;
  structVel: f64;

  coupler: MultiphysicsPortCoupler;
  lastConservativeVal: bool;

  static create(macroDt: f64, lbmSubSteps: i32, mass: f64, stiffness: f64, baseDamping: f64): LiveCosimOrchestrator {
    let o: LiveCosimOrchestrator = 0 as LiveCosimOrchestrator;
    unsafe {
      o = alloc(sizeof(LiveCosimOrchestrator)) as LiveCosimOrchestrator;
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
      o.coupler = 0 as MultiphysicsPortCoupler;
      o.lastConservativeVal = true;
    }
    return o;
  }

  enableAitken(initialOmega: f64, minOmega: f64, maxOmega: f64): void {
    this.useAitken = true;
    this.aitkenOmegaVal = clampF64Hum(initialOmega, 0.01, 1.0);
    this.aitkenMinOmega = minOmega if minOmega > 0.0 else 0.05;
    this.aitkenMaxOmega = maxOmega if maxOmega > this.aitkenMinOmega else 1.0;
  }

  attachPortCoupler(coupler: MultiphysicsPortCoupler): void {
    this.coupler = coupler;
  }

  step(thrustN: f64, cfdDragN: f64, feaDispM: f64): f64 {
    let dt: f64 = this.macroDt;
    this.stepIndex = this.stepIndex + 1;

    let rawDisp: f64 = this.structCompliance;
    let effDisp: f64 = rawDisp;
    if (this.useAitken) {
      let residual: f64 = rawDisp - this.relaxedDisp;
      if (this.stepIndex > 1 && abs(residual - this.prevResidual) > 1.0e-12) {
        let deltaR: f64 = residual - this.prevResidual;
        let newOmega: f64 = -this.aitkenOmegaVal * (this.prevResidual / deltaR);
        this.aitkenOmegaVal = clampF64Hum(newOmega, this.aitkenMinOmega, this.aitkenMaxOmega);
      }
      this.relaxedDisp = this.relaxedDisp + this.aitkenOmegaVal * residual;
      this.prevResidual = residual;
      effDisp = this.relaxedDisp;
    }

    let sVel: f64 = (effDisp - this.prevStructDisp) / dt;
    this.prevStructDisp = effDisp;
    this.structVel = sVel;

    let aeroDrag: f64 = abs(cfdDragN);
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
      this.lastConservativeVal = this.coupler.verifyConservation(1.0e-6, 1.0);
    }
    return this.pos;
  }

  position(): f64 { return this.pos; }
  velocity(): f64 { return this.vel; }
  acceleration(): f64 { return this.accel; }
  structuralCompliance(): f64 { return this.structCompliance; }
  structuralVelocity(): f64 { return this.structVel; }
  aitkenOmega(): f64 { return this.aitkenOmegaVal; }
  appliedThrust(): f64 { return this.lastThrust; }
  aerodynamicDrag(): f64 { return this.lastDrag; }
  time(): f64 { return this.curTime; }
  isConservative(): bool { return this.lastConservativeVal; }
}
