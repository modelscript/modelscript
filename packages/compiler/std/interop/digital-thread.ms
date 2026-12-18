// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Digital Thread: TGG Pattern Engine, Correspondence Coordinator, W3C PROV-O Provenance,
// Deterministic Lockfile & What-If Analyzer, GD&T Stack-Up, Shape Refitter, Two-Phase Simplex Reconciler,
// & Standalone HTML Dashboard Reporter.
// Ported from packages/runtime/src/interop/{correspondence-coordinator,polyglot-transformer,
// tgg-pattern-interpreter,provenance,thread_lockfile,thread_whatif,envelope_compliance,
// gdt_schema,shape_refit,simplex_reconciler}.ts and packages/runtime/src/util/html_reporter.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { fabs, fmax, fmin, isFiniteF64, sqrtF64 } from "../math/elementary";
import { StdBuf, diagBufCount,
  diagBufEmit,
  diagBufNew,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr, } from "../text/buf";
import { stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../text/interner";

// ============================================================================
// Type-Safe IDs, Enums, & Shared Formatting Helpers
// ============================================================================

export newtype PolyNodeId = i32;
export newtype TggRuleId = i32;
export newtype ThreadNodeId = i32;
export newtype ThreadEdgeId = i32;
export newtype ProvEntityId = i32;
export newtype ProvActivityId = i32;
export newtype ProvAgentId = i32;
export newtype ReconcileParamId = i32;

export enum ThreadLinkStatus {
  Sat = 0,
  Unsat = 1,
  Stale = 2
}

export enum SemanticEnvelopeLevel {
  L0 = 0,
  L1 = 1,
  L2 = 2,
  L3 = 3
}

export enum ProvAgentKind {
  Person = 0,
  SoftwareAgent = 1,
  Organization = 2
}

export enum GdtToleranceKind {
  Flatness = 0,
  Straightness = 1,
  Circularity = 2,
  Cylindricity = 3,
  Perpendicularity = 4,
  Parallelism = 5,
  Angularity = 6,
  Position = 7,
  Concentricity = 8,
  Symmetry = 9,
  SurfaceProfile = 10,
  LineProfile = 11,
  CircularRunout = 12,
  TotalRunout = 13,
  LinearDimension = 14,
  Diameter = 15
}

export enum ToleranceMethod {
  WorstCase = 0,
  Rss = 1,
  SixSigma = 2
}

export enum ToleranceViolation {
  ViolNone = 0,
  ViolInterference = 1,
  ViolExcessivePlay = 2
}

export enum ReconcileStatus {
  Optimal = 0,
  Infeasible = 1,
  Unbounded = 2,
  IterationLimit = 3
}

export enum ConstraintSense {
  SenseLe = 0,
  SenseGe = 1,
  SenseEq = 2
}

export enum ProjectionPlane {
  XY = 0,
  XZ = 1,
  YZ = 2
}

export enum WhatIfFlip {
  Unchanged = 0,
  PassToFail = 1,
  FailToPass = 2
}

function bufPushF64Fixed(buf: usize, val: f64, decimals: i32): void {
  if (!isFiniteF64(val)) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
  }
  let scale: f64 = 1.0;
  for (let i: i32 = 0; i < decimals; i += 1) scale *= 10.0;
  let rounded: i64 = (val * scale + 0.5) as i64;
  let scaleI: i64 = scale as i64;
  let intPart: i64 = rounded / scaleI;
  let fracPart: i64 = rounded % scaleI;
  stdBufI32(buf, intPart as i32);
  if (decimals > 0) {
    stdBufByte(buf, 46);
    let div: i64 = scaleI / (10i64);
    while (div >= (1i64)) {
      stdBufByte(buf, (48 + (((fracPart / div) % (10i64)) as i32)));
      div = div / (10i64);
    }
  }
}

function fnv1a32Bytes(p: usize, len: i32, seed: u32): u32 {
  let h: u32 = seed;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (load<u8>(p + (i as usize)) as u32);
    h = h * (16777619u32);
  }
  return h;
}

function bufPushHex32(buf: usize, val: u32): void {
  let shift: i32 = 28;
  while (shift >= 0) {
    let nib: i32 = ((val >> (shift as u32)) & (0xf as u32)) as i32;
    stdBufByte(buf, 48 + nib if nib < 10 else 87 + nib);
    shift -= 4;
  }
}

function hashHex64Into(p: usize, len: i32, outBuf: usize): void {
  let hi: u32 = fnv1a32Bytes(p, len, 2166136261u32);
  let lo: u32 = fnv1a32Bytes(p, len, 0x811c9dc5 as u32 ^ (len as u32));
  lo = (lo ^ (hi >> (16u32))) * (16777619u32);
  bufPushHex32(outBuf, hi);
  bufPushHex32(outBuf, lo);
}

function asciiLower(c: i32): i32 {
  return c + 32 if (c >= 65 && c <= 90) else c;
}

function isAlphaNum(c: i32): bool {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function cmpLex(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): i32 {
  let minL: i32 = aLen if aLen < bLen else bLen;
  for (let i: i32 = 0; i < minL; i += 1) {
    let ca: i32 = load<u8>(aPtr + (i as usize)) as i32;
    let cb: i32 = load<u8>(bPtr + (i as usize)) as i32;
    if (ca != cb) return ca - cb;
  }
  return aLen - bLen;
}

// ============================================================================
// 1. Polyglot Graph, TGG Pattern Engine, Correspondence Coordinator, & Envelope Compliance
// ============================================================================

export struct NumPropResult {
  found: bool;
  val: f64;
}

export struct PolyglotGraph {
  internerPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  nodeNames: ptr<i32>;
  nodeKinds: ptr<i32>;
  nodeTypeSpecs: ptr<i32>;
  propStarts: ptr<i32>;
  propCounts: ptr<i32>;

  propCount: i32;
  propCap: i32;
  propKeys: ptr<i32>;
  propIsNum: ptr<i32>;
  propNumVals: ptr<f64>;
  propStrVals: ptr<i32>;

  create(): ptr<PolyglotGraph> {
    let g: ptr<PolyglotGraph> = stdAlloc(sizeof(PolyglotGraph) as i32) as ptr<PolyglotGraph>;
    g.internerPtr = stringInternerNew(0, 128, 8192);
    g.nodeCount = 0;
    g.nodeCap = 64;
    g.nodeNames = stdAlloc(g.nodeCap * 4) as ptr<i32>;
    g.nodeKinds = stdAlloc(g.nodeCap * 4) as ptr<i32>;
    g.nodeTypeSpecs = stdAlloc(g.nodeCap * 4) as ptr<i32>;
    g.propStarts = stdAlloc(g.nodeCap * 4) as ptr<i32>;
    g.propCounts = stdAlloc(g.nodeCap * 4) as ptr<i32>;

    g.propCount = 0;
    g.propCap = 128;
    g.propKeys = stdAlloc(g.propCap * 4) as ptr<i32>;
    g.propIsNum = stdAlloc(g.propCap * 4) as ptr<i32>;
    g.propNumVals = stdAlloc(g.propCap * 8) as ptr<f64>;
    g.propStrVals = stdAlloc(g.propCap * 4) as ptr<i32>;
    return g;
  }

  intern(p: usize, len: i32): i32 {
    return stringInternerIntern(this.internerPtr, p, len);
  }

  addNode(
    namePtr: usize,
    nameLen: i32,
    kindPtr: usize,
    kindLen: i32,
    typeSpecPtr: usize,
    typeSpecLen: i32
  ): PolyNodeId {
    if (this.nodeCount >= this.nodeCap) {
      let nc: i32 = this.nodeCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nps: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let npc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        nn[i] = this.nodeNames[i];
        nk[i] = this.nodeKinds[i];
        nt[i] = this.nodeTypeSpecs[i];
        nps[i] = this.propStarts[i];
        npc[i] = this.propCounts[i];
      }
      this.nodeNames = nn;
      this.nodeKinds = nk;
      this.nodeTypeSpecs = nt;
      this.propStarts = nps;
      this.propCounts = npc;
      this.nodeCap = nc;
    }
    let id: i32 = this.nodeCount;
    this.nodeNames[id] = this.intern(namePtr, nameLen);
    this.nodeKinds[id] = this.intern(kindPtr, kindLen) if kindPtr != 0 && kindLen > 0 else -1;
    this.nodeTypeSpecs[id] = this.intern(typeSpecPtr, typeSpecLen) if typeSpecPtr != 0 && typeSpecLen > 0 else -1;
    this.propStarts[id] = this.propCount;
    this.propCounts[id] = 0;
    this.nodeCount = id + 1;
    return id as PolyNodeId;
  }

  ensurePropCap(): void {
    if (this.propCount < this.propCap) return;
    let nc: i32 = this.propCap * 2;
    let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ni: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nn: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.propCount; i += 1) {
      nk[i] = this.propKeys[i];
      ni[i] = this.propIsNum[i];
      nn[i] = this.propNumVals[i];
      ns[i] = this.propStrVals[i];
    }
    this.propKeys = nk;
    this.propIsNum = ni;
    this.propNumVals = nn;
    this.propStrVals = ns;
    this.propCap = nc;
  }

  setNumProp(nodeId: PolyNodeId, keyPtr: usize, keyLen: i32, val: f64): void {
    let nid: i32 = nodeId as i32;
    if (nid < 0 || nid >= this.nodeCount) return;
    let keyId: i32 = this.intern(keyPtr, keyLen);
    let start: i32 = this.propStarts[nid];
    let cnt: i32 = this.propCounts[nid];
    for (let i: i32 = 0; i < cnt; i += 1) {
      if (this.propKeys[start + i] == keyId) {
        this.propIsNum[start + i] = 1;
        this.propNumVals[start + i] = val;
        return;
      }
    }
    // Append property slot (contiguous if last node, otherwise relocate node's slice)
    this.ensurePropCap();
    if (start + cnt == this.propCount) {
      let pid: i32 = this.propCount;
      this.propKeys[pid] = keyId;
      this.propIsNum[pid] = 1;
      this.propNumVals[pid] = val;
      this.propStrVals[pid] = -1;
      this.propCount = pid + 1;
      this.propCounts[nid] = cnt + 1;
    } else {
      let newStart: i32 = this.propCount;
      for (let i: i32 = 0; i < cnt; i += 1) {
        this.ensurePropCap();
        let dst: i32 = this.propCount;
        this.propKeys[dst] = this.propKeys[start + i];
        this.propIsNum[dst] = this.propIsNum[start + i];
        this.propNumVals[dst] = this.propNumVals[start + i];
        this.propStrVals[dst] = this.propStrVals[start + i];
        this.propCount = dst + 1;
      }
      this.ensurePropCap();
      let dstNew: i32 = this.propCount;
      this.propKeys[dstNew] = keyId;
      this.propIsNum[dstNew] = 1;
      this.propNumVals[dstNew] = val;
      this.propStrVals[dstNew] = -1;
      this.propCount = dstNew + 1;
      this.propStarts[nid] = newStart;
      this.propCounts[nid] = cnt + 1;
    }
  }

  getNumProp(nodeId: PolyNodeId, keyId: i32): NumPropResult {
    let nid: i32 = nodeId as i32;
    if (nid < 0 || nid >= this.nodeCount) return NumPropResult { found: false, val: 0.0 };
    let start: i32 = this.propStarts[nid];
    let cnt: i32 = this.propCounts[nid];
    for (let i: i32 = 0; i < cnt; i += 1) {
      if (this.propKeys[start + i] == keyId && this.propIsNum[start + i] != 0) {
        return NumPropResult { found: true, val: this.propNumVals[start + i] };
      }
    }
    return NumPropResult { found: false, val: 0.0 };
  }
}

// Declarative TGG Rule Table supporting forward/backward evaluation and affine property inversion
export struct TggPatternEngine {
  graph: ptr<PolyglotGraph>;
  ruleCount: i32;
  ruleCap: i32;
  ruleNames: ptr<i32>;
  srcKinds: ptr<i32>;
  tgtKinds: ptr<i32>;
  srcPropKeys: ptr<i32>;
  tgtPropKeys: ptr<i32>;
  scales: ptr<f64>;
  offsets: ptr<f64>;
  priorities: ptr<i32>;
  leakedFlags: ptr<i32>;

  create(graph: ptr<PolyglotGraph>): ptr<TggPatternEngine> {
    let e: ptr<TggPatternEngine> = stdAlloc(sizeof(TggPatternEngine) as i32) as ptr<TggPatternEngine>;
    e.graph = graph;
    e.ruleCount = 0;
    e.ruleCap = 32;
    e.ruleNames = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    e.srcKinds = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    e.tgtKinds = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    e.srcPropKeys = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    e.tgtPropKeys = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    e.scales = stdAlloc(e.ruleCap * 8) as ptr<f64>;
    e.offsets = stdAlloc(e.ruleCap * 8) as ptr<f64>;
    e.priorities = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    e.leakedFlags = stdAlloc(e.ruleCap * 4) as ptr<i32>;
    return e;
  }

  addAffineRule(
    ruleNamePtr: usize,
    ruleNameLen: i32,
    srcKindPtr: usize,
    srcKindLen: i32,
    tgtKindPtr: usize,
    tgtKindLen: i32,
    srcPropPtr: usize,
    srcPropLen: i32,
    tgtPropPtr: usize,
    tgtPropLen: i32,
    scale: f64,
    offset: f64,
    priority: i32
  ): TggRuleId {
    if (this.ruleCount >= this.ruleCap) {
      let nc: i32 = this.ruleCap * 2;
      let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nsk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ntk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nsp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ntp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nsc: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nof: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let npr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nlk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.ruleCount; i += 1) {
        nr[i] = this.ruleNames[i];
        nsk[i] = this.srcKinds[i];
        ntk[i] = this.tgtKinds[i];
        nsp[i] = this.srcPropKeys[i];
        ntp[i] = this.tgtPropKeys[i];
        nsc[i] = this.scales[i];
        nof[i] = this.offsets[i];
        npr[i] = this.priorities[i];
        nlk[i] = this.leakedFlags[i];
      }
      this.ruleNames = nr;
      this.srcKinds = nsk;
      this.tgtKinds = ntk;
      this.srcPropKeys = nsp;
      this.tgtPropKeys = ntp;
      this.scales = nsc;
      this.offsets = nof;
      this.priorities = npr;
      this.leakedFlags = nlk;
      this.ruleCap = nc;
    }
    let id: i32 = this.ruleCount;
    let g: ptr<PolyglotGraph> = this.graph;
    this.ruleNames[id] = g.intern(ruleNamePtr, ruleNameLen);
    this.srcKinds[id] = g.intern(srcKindPtr, srcKindLen);
    this.tgtKinds[id] = g.intern(tgtKindPtr, tgtKindLen);
    this.srcPropKeys[id] = g.intern(srcPropPtr, srcPropLen);
    this.tgtPropKeys[id] = g.intern(tgtPropPtr, tgtPropLen);
    this.scales[id] = scale;
    this.offsets[id] = offset;
    this.priorities[id] = priority;
    this.leakedFlags[id] = 1 if fabs(scale) < 1.0e-15 else 0;
    this.ruleCount = id + 1;
    return id as TggRuleId;
  }

  leakedRuleCount(): i32 {
    let c: i32 = 0;
    for (let i: i32 = 0; i < this.ruleCount; i += 1) {
      if (this.leakedFlags[i] != 0) c += 1;
    }
    return c;
  }

  evaluateForward(srcNode: PolyNodeId): PolyNodeId {
    let g: ptr<PolyglotGraph> = this.graph;
    let sid: i32 = srcNode as i32;
    if (sid < 0 || sid >= g.nodeCount) return -1 as PolyNodeId;
    let sKind: i32 = g.nodeKinds[sid];
    let bestRule: i32 = -1;
    let bestPri: i32 = -2147483647;
    for (let r: i32 = 0; r < this.ruleCount; r += 1) {
      if (this.srcKinds[r] == sKind && this.priorities[r] > bestPri) {
        bestPri = this.priorities[r];
        bestRule = r;
      }
    }
    if (bestRule < 0) return -1 as PolyNodeId;

    let nameId: i32 = g.nodeNames[sid];
    let tgtKindId: i32 = this.tgtKinds[bestRule];
    let tgtNode: PolyNodeId = g.addNode(
      stringInternerPtr(g.internerPtr, nameId),
      stringInternerLen(g.internerPtr, nameId),
      stringInternerPtr(g.internerPtr, tgtKindId),
      stringInternerLen(g.internerPtr, tgtKindId),
      0,
      0
    );
    let srcProp: NumPropResult = g.getNumProp(srcNode, this.srcPropKeys[bestRule]);
    if (srcProp.found) {
      let tgtVal: f64 = this.scales[bestRule] * srcProp.val + this.offsets[bestRule];
      let tk: i32 = this.tgtPropKeys[bestRule];
      g.setNumProp(tgtNode, stringInternerPtr(g.internerPtr, tk), stringInternerLen(g.internerPtr, tk), tgtVal);
    }
    return tgtNode;
  }

  evaluateBackward(tgtNode: PolyNodeId): PolyNodeId {
    let g: ptr<PolyglotGraph> = this.graph;
    let tid: i32 = tgtNode as i32;
    if (tid < 0 || tid >= g.nodeCount) return -1 as PolyNodeId;
    let tKind: i32 = g.nodeKinds[tid];
    let bestRule: i32 = -1;
    let bestPri: i32 = -2147483647;
    for (let r: i32 = 0; r < this.ruleCount; r += 1) {
      if (this.tgtKinds[r] == tKind && this.priorities[r] > bestPri) {
        bestPri = this.priorities[r];
        bestRule = r;
      }
    }
    if (bestRule < 0 || fabs(this.scales[bestRule]) < 1.0e-15) return -1 as PolyNodeId;

    let nameId: i32 = g.nodeNames[tid];
    let srcKindId: i32 = this.srcKinds[bestRule];
    let srcNode: PolyNodeId = g.addNode(
      stringInternerPtr(g.internerPtr, nameId),
      stringInternerLen(g.internerPtr, nameId),
      stringInternerPtr(g.internerPtr, srcKindId),
      stringInternerLen(g.internerPtr, srcKindId),
      0,
      0
    );
    let tgtProp: NumPropResult = g.getNumProp(tgtNode, this.tgtPropKeys[bestRule]);
    if (tgtProp.found) {
      let srcVal: f64 = (tgtProp.val - this.offsets[bestRule]) / this.scales[bestRule];
      let sk: i32 = this.srcPropKeys[bestRule];
      g.setNumProp(srcNode, stringInternerPtr(g.internerPtr, sk), stringInternerLen(g.internerPtr, sk), srcVal);
    }
    return srcNode;
  }

  // 5-gate Semantic Envelope compliance check with deterministic PRNG GetPut & PutGet lens fuzzing.
  verifyEnvelopeCompliance(
    level: SemanticEnvelopeLevel,
    srcKindPtr: usize,
    srcKindLen: i32,
    srcPropPtr: usize,
    srcPropLen: i32,
    tgtPropPtr: usize,
    tgtPropLen: i32,
    iterations: i32,
    tol: f64
  ): bool {
    if (this.ruleCount <= 0 || this.leakedRuleCount() > 0) return false;
    let g: ptr<PolyglotGraph> = this.graph;
    let srcPropId: i32 = g.intern(srcPropPtr, srcPropLen);
    let tgtPropId: i32 = g.intern(tgtPropPtr, tgtPropLen);
    let iters: i32 = iterations if iterations > 0 else 50;
    let rngState: i64 = 0x9e3779b9 as i64;
    let rngInc: i64 = 3i64;

    for (let i: i32 = 0; i < iters; i += 1) {
      rngState = rngState * (6364136223846793005i64) + rngInc;
      let u1: f64 = (((rngState >> (16i64)) & (0x7fffffff as i64)) as f64) / 2147483648.0;
      rngState = rngState * (6364136223846793005i64) + rngInc;
      let u2: f64 = (((rngState >> (16i64)) & (0x7fffffff as i64)) as f64) / 2147483648.0;
      let x0: f64 = 1.0 + 100.0 * u1;
      let src: PolyNodeId = g.addNode("fuzz" as usize, 4, srcKindPtr, srcKindLen, 0, 0);
      g.setNumProp(src, srcPropPtr, srcPropLen, x0);

      let fwd: PolyNodeId = this.evaluateForward(src);
      if ((fwd as i32) < 0) return false;

      let bwd: PolyNodeId = this.evaluateBackward(fwd);
      if ((bwd as i32) < 0) return false;

      let xRound: NumPropResult = g.getNumProp(bwd, srcPropId);
      if (!xRound.found || fabs(xRound.val - x0) > tol) return false;

      // PutGet perturbation check for L2/L3 (and all levels)
      let y0: NumPropResult = g.getNumProp(fwd, tgtPropId);
      if (!y0.found) return false;
      let yPerturbed: f64 = y0.val + (u2 - 0.5) * 10.0;
      g.setNumProp(fwd, tgtPropPtr, tgtPropLen, yPerturbed);
      let bwd2: PolyNodeId = this.evaluateBackward(fwd);
      if ((bwd2 as i32) < 0) return false;
      let fwd2: PolyNodeId = this.evaluateForward(bwd2);
      if ((fwd2 as i32) < 0) return false;
      let yRound: NumPropResult = g.getNumProp(fwd2, tgtPropId);
      if (!yRound.found || fabs(yRound.val - yPerturbed) > tol) return false;
    }
    return (level as i32) >= 0;
  }
}

export struct CorrespondenceCoordinator {
  internerPtr: usize;
  diagBufPtr: usize;
  pool: ptr<ScratchPool>;

  nodeCount: i32;
  nodeCap: i32;
  nodeLangs: ptr<i32>;
  nodeKinds: ptr<i32>;
  nodeNames: ptr<i32>;
  nodeNormNames: ptr<i32>;
  nodeFiles: ptr<i32>;
  nodeRangeMin: ptr<f64>;
  nodeRangeMax: ptr<f64>;
  nodeHasRange: ptr<i32>;

  edgeCount: i32;
  edgeCap: i32;
  edgeFrom: ptr<ThreadNodeId>;
  edgeTo: ptr<ThreadNodeId>;
  edgeRuleIds: ptr<i32>;
  edgeConfidence: ptr<f64>;

  create(pool: ptr<ScratchPool>): ptr<CorrespondenceCoordinator> {
    let c: ptr<CorrespondenceCoordinator> = stdAlloc(sizeof(CorrespondenceCoordinator) as i32) as ptr<CorrespondenceCoordinator>;
    c.internerPtr = stringInternerNew(0, 256, 16384);
    c.diagBufPtr = diagBufNew(0, 32);
    c.pool = pool if (pool as usize) != 0 else scratchPoolNew(8192);

    c.nodeCount = 0;
    c.nodeCap = 64;
    c.nodeLangs = stdAlloc(c.nodeCap * 4) as ptr<i32>;
    c.nodeKinds = stdAlloc(c.nodeCap * 4) as ptr<i32>;
    c.nodeNames = stdAlloc(c.nodeCap * 4) as ptr<i32>;
    c.nodeNormNames = stdAlloc(c.nodeCap * 4) as ptr<i32>;
    c.nodeFiles = stdAlloc(c.nodeCap * 4) as ptr<i32>;
    c.nodeRangeMin = stdAlloc(c.nodeCap * 8) as ptr<f64>;
    c.nodeRangeMax = stdAlloc(c.nodeCap * 8) as ptr<f64>;
    c.nodeHasRange = stdAlloc(c.nodeCap * 4) as ptr<i32>;

    c.edgeCount = 0;
    c.edgeCap = 128;
    c.edgeFrom = stdAlloc(c.edgeCap * 4) as ptr<ThreadNodeId>;
    c.edgeTo = stdAlloc(c.edgeCap * 4) as ptr<ThreadNodeId>;
    c.edgeRuleIds = stdAlloc(c.edgeCap * 4) as ptr<i32>;
    c.edgeConfidence = stdAlloc(c.edgeCap * 8) as ptr<f64>;
    return c;
  }

  internNormalized(p: usize, len: i32): i32 {
    let buf: StdBuf = stdBufNew(len if len > 0 else 8);
    for (let i: i32 = 0; i < len; i += 1) {
      let ch: i32 = load<u8>(p + (i as usize)) as i32;
      if (isAlphaNum(ch)) stdBufByte(buf, asciiLower(ch));
    }
    return stringInternerIntern(this.internerPtr, stdBufDataPtr(buf), stdBufLen(buf));
  }

  addNode(
    langPtr: usize,
    langLen: i32,
    kindPtr: usize,
    kindLen: i32,
    namePtr: usize,
    nameLen: i32,
    filePtr: usize,
    fileLen: i32
  ): ThreadNodeId {
    if (this.nodeCount >= this.nodeCap) {
      let nc: i32 = this.nodeCap * 2;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nnn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr0: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nr1: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        nl[i] = this.nodeLangs[i];
        nk[i] = this.nodeKinds[i];
        nn[i] = this.nodeNames[i];
        nnn[i] = this.nodeNormNames[i];
        nf[i] = this.nodeFiles[i];
        nr0[i] = this.nodeRangeMin[i];
        nr1[i] = this.nodeRangeMax[i];
        nhr[i] = this.nodeHasRange[i];
      }
      this.nodeLangs = nl;
      this.nodeKinds = nk;
      this.nodeNames = nn;
      this.nodeNormNames = nnn;
      this.nodeFiles = nf;
      this.nodeRangeMin = nr0;
      this.nodeRangeMax = nr1;
      this.nodeHasRange = nhr;
      this.nodeCap = nc;
    }
    let id: i32 = this.nodeCount;
    this.nodeLangs[id] = stringInternerIntern(this.internerPtr, langPtr, langLen);
    this.nodeKinds[id] = stringInternerIntern(this.internerPtr, kindPtr, kindLen);
    this.nodeNames[id] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.nodeNormNames[id] = this.internNormalized(namePtr, nameLen);
    this.nodeFiles[id] = stringInternerIntern(this.internerPtr, filePtr, fileLen);
    this.nodeRangeMin[id] = 0.0;
    this.nodeRangeMax[id] = 0.0;
    this.nodeHasRange[id] = 0;
    this.nodeCount = id + 1;
    return id as ThreadNodeId;
  }

  setNodeRange(nodeId: ThreadNodeId, lo: f64, hi: f64): void {
    let id: i32 = nodeId as i32;
    if (id < 0 || id >= this.nodeCount) return;
    this.nodeRangeMin[id] = lo;
    this.nodeRangeMax[id] = hi;
    this.nodeHasRange[id] = 1;
  }

  addEdge(
    fromNode: ThreadNodeId,
    toNode: ThreadNodeId,
    rulePtr: usize,
    ruleLen: i32,
    confidence: f64
  ): ThreadEdgeId {
    if (this.edgeCount >= this.edgeCap) {
      let nc: i32 = this.edgeCap * 2;
      let nf: ptr<ThreadNodeId> = stdAlloc(nc * 4) as ptr<ThreadNodeId>;
      let nt: ptr<ThreadNodeId> = stdAlloc(nc * 4) as ptr<ThreadNodeId>;
      let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ncf: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.edgeCount; i += 1) {
        nf[i] = this.edgeFrom[i];
        nt[i] = this.edgeTo[i];
        nr[i] = this.edgeRuleIds[i];
        ncf[i] = this.edgeConfidence[i];
      }
      this.edgeFrom = nf;
      this.edgeTo = nt;
      this.edgeRuleIds = nr;
      this.edgeConfidence = ncf;
      this.edgeCap = nc;
    }
    let id: i32 = this.edgeCount;
    this.edgeFrom[id] = fromNode;
    this.edgeTo[id] = toNode;
    this.edgeRuleIds[id] = stringInternerIntern(this.internerPtr, rulePtr, ruleLen);
    this.edgeConfidence[id] = confidence;
    this.edgeCount = id + 1;
    return id as ThreadEdgeId;
  }

  // Matches cross-language nodes sharing normalized identifiers and validates range compatibility.
  reconcileCorrespondences(): i32 {
    let matched: i32 = 0;
    let ruleIdPtr: usize = "norm-id-match" as usize;
    for (let i: i32 = 0; i < this.nodeCount; i += 1) {
      for (let j: i32 = i + 1; j < this.nodeCount; j += 1) {
        if (this.nodeLangs[i] != this.nodeLangs[j] && this.nodeNormNames[i] == this.nodeNormNames[j]) {
          this.addEdge(i as ThreadNodeId, j as ThreadNodeId, ruleIdPtr, 13, 1.0);
          matched += 1;
          if (this.nodeHasRange[i] != 0 && this.nodeHasRange[j] != 0) {
            if (this.nodeRangeMax[i] < this.nodeRangeMin[j] || this.nodeRangeMax[j] < this.nodeRangeMin[i]) {
              let msg: usize = "Disjoint cross-domain range" as usize;
              diagBufEmit(this.diagBufPtr, 4101, i, j, msg, 27);
            }
          }
        }
      }
    }
    return matched;
  }

  // BFS blast-radius analysis starting from `rootNode`. Writes impacted node IDs into `outNodes`.
  impactAnalysis(rootNode: ThreadNodeId, outNodes: ptr<ThreadNodeId>, maxOut: i32): i32 {
    let r: i32 = rootNode as i32;
    if (r < 0 || r >= this.nodeCount || maxOut <= 0) return 0;
    with (scratchScope(this.pool)) {
      let visited: ptr<i32> = this.pool.allocI32(this.nodeCount);
      let queue: ptr<i32> = this.pool.allocI32(this.nodeCount);
      for (let i: i32 = 0; i < this.nodeCount; i += 1) visited[i] = 0;

      let head: i32 = 0;
      let tail: i32 = 0;
      visited[r] = 1;
      queue[tail] = r;
      tail += 1;
      let cnt: i32 = 0;

      while (head < tail) {
        let cur: i32 = queue[head];
        head += 1;
        if (cur != r && cnt < maxOut) {
          outNodes[cnt] = cur as ThreadNodeId;
          cnt += 1;
        }
        for (let e: i32 = 0; e < this.edgeCount; e += 1) {
          let f: i32 = this.edgeFrom[e] as i32;
          let t: i32 = this.edgeTo[e] as i32;
          if (f == cur && visited[t] == 0) {
            visited[t] = 1;
            queue[tail] = t;
            tail += 1;
          } else if (t == cur && visited[f] == 0) {
            visited[f] = 1;
            queue[tail] = f;
            tail += 1;
          }
        }
      }
      return cnt;
    }
    return 0;
  }

  diagCount(): i32 {
    return diagBufCount(this.diagBufPtr);
  }
}

// ============================================================================
// 2. W3C PROV-O Provenance Graph & Audit Engine (provenance.ts)
// ============================================================================

export struct ProvenanceGraph {
  internerPtr: usize;
  pool: ptr<ScratchPool>;

  agentCount: i32;
  agentCap: i32;
  agentIds: ptr<i32>;
  agentKinds: ptr<i32>;
  agentNames: ptr<i32>;

  entityCount: i32;
  entityCap: i32;
  entityIds: ptr<i32>;
  entityTypes: ptr<i32>;
  entityHashes: ptr<i32>;
  entityGenBy: ptr<i32>;
  entityAttrTo: ptr<i32>;
  derivStarts: ptr<i32>;
  derivCounts: ptr<i32>;

  derivCount: i32;
  derivCap: i32;
  derivTargets: ptr<ProvEntityId>;

  actCount: i32;
  actCap: i32;
  actIds: ptr<i32>;
  actTypes: ptr<i32>;
  actAgents: ptr<i32>;
  usedStarts: ptr<i32>;
  usedCounts: ptr<i32>;

  usedCount: i32;
  usedCap: i32;
  usedEntities: ptr<ProvEntityId>;

  create(pool: ptr<ScratchPool>): ptr<ProvenanceGraph> {
    let g: ptr<ProvenanceGraph> = stdAlloc(sizeof(ProvenanceGraph) as i32) as ptr<ProvenanceGraph>;
    g.internerPtr = stringInternerNew(0, 128, 8192);
    g.pool = pool if (pool as usize) != 0 else scratchPoolNew(4096);

    g.agentCount = 0; g.agentCap = 16;
    g.agentIds = stdAlloc(g.agentCap * 4) as ptr<i32>;
    g.agentKinds = stdAlloc(g.agentCap * 4) as ptr<i32>;
    g.agentNames = stdAlloc(g.agentCap * 4) as ptr<i32>;

    g.entityCount = 0; g.entityCap = 64;
    g.entityIds = stdAlloc(g.entityCap * 4) as ptr<i32>;
    g.entityTypes = stdAlloc(g.entityCap * 4) as ptr<i32>;
    g.entityHashes = stdAlloc(g.entityCap * 4) as ptr<i32>;
    g.entityGenBy = stdAlloc(g.entityCap * 4) as ptr<i32>;
    g.entityAttrTo = stdAlloc(g.entityCap * 4) as ptr<i32>;
    g.derivStarts = stdAlloc(g.entityCap * 4) as ptr<i32>;
    g.derivCounts = stdAlloc(g.entityCap * 4) as ptr<i32>;

    g.derivCount = 0; g.derivCap = 128;
    g.derivTargets = stdAlloc(g.derivCap * 4) as ptr<ProvEntityId>;

    g.actCount = 0; g.actCap = 32;
    g.actIds = stdAlloc(g.actCap * 4) as ptr<i32>;
    g.actTypes = stdAlloc(g.actCap * 4) as ptr<i32>;
    g.actAgents = stdAlloc(g.actCap * 4) as ptr<i32>;
    g.usedStarts = stdAlloc(g.actCap * 4) as ptr<i32>;
    g.usedCounts = stdAlloc(g.actCap * 4) as ptr<i32>;

    g.usedCount = 0; g.usedCap = 128;
    g.usedEntities = stdAlloc(g.usedCap * 4) as ptr<ProvEntityId>;
    return g;
  }

  hashContent(contentPtr: usize, contentLen: i32): i32 {
    let buf: StdBuf = stdBufNew(32);
    stdBufStr(buf, "sha256:" as ptr<u8>);
    hashHex64Into(contentPtr, contentLen, buf);
    return stringInternerIntern(this.internerPtr, stdBufDataPtr(buf), stdBufLen(buf));
  }

  addAgent(
    idPtr: usize,
    idLen: i32,
    kind: ProvAgentKind,
    namePtr: usize,
    nameLen: i32
  ): ProvAgentId {
    if (this.agentCount >= this.agentCap) {
      let nc: i32 = this.agentCap * 2;
      let ni: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.agentCount; i += 1) {
        ni[i] = this.agentIds[i];
        nk[i] = this.agentKinds[i];
        nn[i] = this.agentNames[i];
      }
      this.agentIds = ni;
      this.agentKinds = nk;
      this.agentNames = nn;
      this.agentCap = nc;
    }
    let idx: i32 = this.agentCount;
    this.agentIds[idx] = stringInternerIntern(this.internerPtr, idPtr, idLen);
    this.agentKinds[idx] = kind as i32;
    this.agentNames[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.agentCount = idx + 1;
    return idx as ProvAgentId;
  }

  addEntity(
    idPtr: usize,
    idLen: i32,
    typePtr: usize,
    typeLen: i32,
    contentPtr: usize,
    contentLen: i32
  ): ProvEntityId {
    if (this.entityCount >= this.entityCap) {
      let nc: i32 = this.entityCap * 2;
      let ni: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nh: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ng: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nds: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ndc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.entityCount; i += 1) {
        ni[i] = this.entityIds[i];
        nt[i] = this.entityTypes[i];
        nh[i] = this.entityHashes[i];
        ng[i] = this.entityGenBy[i];
        na[i] = this.entityAttrTo[i];
        nds[i] = this.derivStarts[i];
        ndc[i] = this.derivCounts[i];
      }
      this.entityIds = ni;
      this.entityTypes = nt;
      this.entityHashes = nh;
      this.entityGenBy = ng;
      this.entityAttrTo = na;
      this.derivStarts = nds;
      this.derivCounts = ndc;
      this.entityCap = nc;
    }
    let idx: i32 = this.entityCount;
    this.entityIds[idx] = stringInternerIntern(this.internerPtr, idPtr, idLen);
    this.entityTypes[idx] = stringInternerIntern(this.internerPtr, typePtr, typeLen);
    this.entityHashes[idx] = this.hashContent(contentPtr, contentLen) if contentPtr != 0 && contentLen > 0 else -1;
    this.entityGenBy[idx] = -1;
    this.entityAttrTo[idx] = -1;
    this.derivStarts[idx] = this.derivCount;
    this.derivCounts[idx] = 0;
    this.entityCount = idx + 1;
    return idx as ProvEntityId;
  }

  recordActivity(
    actIdPtr: usize,
    actIdLen: i32,
    actTypePtr: usize,
    actTypeLen: i32,
    agentId: ProvAgentId,
    used: ptr<ProvEntityId>,
    nUsed: i32,
    generated: ptr<ProvEntityId>,
    nGen: i32
  ): ProvActivityId {
    if (this.actCount >= this.actCap) {
      let nc: i32 = this.actCap * 2;
      let ni: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nus: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nuc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.actCount; i += 1) {
        ni[i] = this.actIds[i];
        nt[i] = this.actTypes[i];
        na[i] = this.actAgents[i];
        nus[i] = this.usedStarts[i];
        nuc[i] = this.usedCounts[i];
      }
      this.actIds = ni;
      this.actTypes = nt;
      this.actAgents = na;
      this.usedStarts = nus;
      this.usedCounts = nuc;
      this.actCap = nc;
    }
    let aIdx: i32 = this.actCount;
    this.actIds[aIdx] = stringInternerIntern(this.internerPtr, actIdPtr, actIdLen);
    this.actTypes[aIdx] = stringInternerIntern(this.internerPtr, actTypePtr, actTypeLen);
    this.actAgents[aIdx] = agentId as i32;
    this.usedStarts[aIdx] = this.usedCount;
    this.usedCounts[aIdx] = nUsed if nUsed > 0 else 0;
    this.actCount = aIdx + 1;

    for (let u: i32 = 0; u < nUsed; u += 1) {
      if (this.usedCount >= this.usedCap) {
        let nc: i32 = this.usedCap * 2;
        let nu: ptr<ProvEntityId> = stdAlloc(nc * 4) as ptr<ProvEntityId>;
        for (let k: i32 = 0; k < this.usedCount; k += 1) nu[k] = this.usedEntities[k];
        this.usedEntities = nu;
        this.usedCap = nc;
      }
      this.usedEntities[this.usedCount] = used[u];
      this.usedCount += 1;
    }

    for (let g: i32 = 0; g < nGen; g += 1) {
      let eid: i32 = generated[g] as i32;
      if (eid < 0 || eid >= this.entityCount) continue;
      this.entityGenBy[eid] = aIdx;
      this.derivStarts[eid] = this.derivCount;
      this.derivCounts[eid] = nUsed if nUsed > 0 else 0;
      for (let u: i32 = 0; u < nUsed; u += 1) {
        if (this.derivCount >= this.derivCap) {
          let nc: i32 = this.derivCap * 2;
          let nd: ptr<ProvEntityId> = stdAlloc(nc * 4) as ptr<ProvEntityId>;
          for (let k: i32 = 0; k < this.derivCount; k += 1) nd[k] = this.derivTargets[k];
          this.derivTargets = nd;
          this.derivCap = nc;
        }
        this.derivTargets[this.derivCount] = used[u];
        this.derivCount += 1;
      }
    }
    return aIdx as ProvActivityId;
  }

  // Walks causal derivation chain backward; returns count of root entities (>= 1 if valid, -1 if invalid).
  verifyLineage(entityId: ProvEntityId, outRoots: ptr<ProvEntityId>, maxRoots: i32): i32 {
    let start: i32 = entityId as i32;
    if (start < 0 || start >= this.entityCount) return -1;
    with (scratchScope(this.pool)) {
      let visited: ptr<i32> = this.pool.allocI32(this.entityCount);
      let stack: ptr<i32> = this.pool.allocI32(this.entityCount);
      for (let i: i32 = 0; i < this.entityCount; i += 1) visited[i] = 0;

      let sp: i32 = 0;
      stack[sp] = start;
      sp += 1;
      let rootCnt: i32 = 0;

      while (sp > 0) {
        sp -= 1;
        let cur: i32 = stack[sp];
        if (cur < 0 || cur >= this.entityCount) return -1;
        if (visited[cur] != 0) continue;
        visited[cur] = 1;

        let dCnt: i32 = this.derivCounts[cur];
        if (dCnt <= 0) {
          if ((outRoots as usize) != 0 && rootCnt < maxRoots) outRoots[rootCnt] = cur as ProvEntityId;
          rootCnt += 1;
        } else {
          let dStart: i32 = this.derivStarts[cur];
          for (let i: i32 = 0; i < dCnt; i += 1) {
            let par: i32 = this.derivTargets[dStart + i] as i32;
            if (par < 0 || par >= this.entityCount) return -1;
            if (visited[par] == 0) {
              stack[sp] = par;
              sp += 1;
            }
          }
        }
      }
      return rootCnt if rootCnt > 0 else -1;
    }
    return -1;
  }

  toJsonLd(outBuf: usize): void {
    stdBufStr(outBuf, "{\n  \"@context\": {\"prov\": \"http://www.w3.org/ns/prov#\", \"ms\": \"https://modelscript.io/schema/thread#\"},\n  \"@graph\": [\n" as ptr<u8>);
    let first: bool = true;
    for (let i: i32 = 0; i < this.agentCount; i += 1) {
      if (!first) stdBufStr(outBuf, ",\n" as ptr<u8>);
      first = false;
      stdBufStr(outBuf, "    {\"@id\": \"agent:" as ptr<u8>);
      stdBufSlice(outBuf, stringInternerPtr(this.internerPtr, this.agentIds[i]), stringInternerLen(this.internerPtr, this.agentIds[i]));
      stdBufStr(outBuf, "\", \"@type\": [\"prov:Agent\"], \"prov:name\": \"" as ptr<u8>);
      stdBufSlice(outBuf, stringInternerPtr(this.internerPtr, this.agentNames[i]), stringInternerLen(this.internerPtr, this.agentNames[i]));
      stdBufStr(outBuf, "\"}" as ptr<u8>);
    }
    for (let i: i32 = 0; i < this.entityCount; i += 1) {
      if (!first) stdBufStr(outBuf, ",\n" as ptr<u8>);
      first = false;
      stdBufStr(outBuf, "    {\"@id\": \"entity:" as ptr<u8>);
      stdBufSlice(outBuf, stringInternerPtr(this.internerPtr, this.entityIds[i]), stringInternerLen(this.internerPtr, this.entityIds[i]));
      stdBufStr(outBuf, "\", \"@type\": [\"prov:Entity\", \"ms:" as ptr<u8>);
      stdBufSlice(outBuf, stringInternerPtr(this.internerPtr, this.entityTypes[i]), stringInternerLen(this.internerPtr, this.entityTypes[i]));
      stdBufStr(outBuf, "\"]" as ptr<u8>);
      if (this.entityHashes[i] >= 0) {
        stdBufStr(outBuf, ", \"ms:contentHash\": \"" as ptr<u8>);
        stdBufSlice(outBuf, stringInternerPtr(this.internerPtr, this.entityHashes[i]), stringInternerLen(this.internerPtr, this.entityHashes[i]));
        stdBufByte(outBuf, 34);
      }
      stdBufByte(outBuf, 125);
    }
    stdBufStr(outBuf, "\n  ]\n}\n" as ptr<u8>);
  }
}

// ============================================================================
// 3. Digital Thread Lockfile & What-If Analyzer (thread_lockfile.ts, thread_whatif.ts)
// ============================================================================

export struct ThreadLockfileDiff {
  isClean: bool;
  addedCount: i32;
  removedCount: i32;
  changedCount: i32;
  regressedToUnsatCount: i32;
  fileHashChangeCount: i32;
}

export struct ThreadLockfile {
  internerPtr: usize;
  overallStatus: ThreadLinkStatus;
  workspaceHashId: i32;

  fileCount: i32;
  fileCap: i32;
  fileNames: ptr<i32>;
  fileHashes: ptr<i32>;

  linkCount: i32;
  linkCap: i32;
  linkIds: ptr<i32>;
  linkValues: ptr<i32>;
  linkUnits: ptr<i32>;
  linkStatus: ptr<i32>;

  create(): ptr<ThreadLockfile> {
    let lf: ptr<ThreadLockfile> = stdAlloc(sizeof(ThreadLockfile) as i32) as ptr<ThreadLockfile>;
    lf.internerPtr = stringInternerNew(0, 128, 8192);
    lf.overallStatus = ThreadLinkStatus.Sat;
    lf.workspaceHashId = -1;

    lf.fileCount = 0; lf.fileCap = 32;
    lf.fileNames = stdAlloc(lf.fileCap * 4) as ptr<i32>;
    lf.fileHashes = stdAlloc(lf.fileCap * 4) as ptr<i32>;

    lf.linkCount = 0; lf.linkCap = 64;
    lf.linkIds = stdAlloc(lf.linkCap * 4) as ptr<i32>;
    lf.linkValues = stdAlloc(lf.linkCap * 4) as ptr<i32>;
    lf.linkUnits = stdAlloc(lf.linkCap * 4) as ptr<i32>;
    lf.linkStatus = stdAlloc(lf.linkCap * 4) as ptr<i32>;
    return lf;
  }

  addFile(namePtr: usize, nameLen: i32, contentPtr: usize, contentLen: i32): void {
    if (this.fileCount >= this.fileCap) {
      let nc: i32 = this.fileCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nh: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.fileCount; i += 1) {
        nn[i] = this.fileNames[i];
        nh[i] = this.fileHashes[i];
      }
      this.fileNames = nn;
      this.fileHashes = nh;
      this.fileCap = nc;
    }
    let hBuf: StdBuf = stdBufNew(32);
    hashHex64Into(contentPtr, contentLen, hBuf);
    let idx: i32 = this.fileCount;
    this.fileNames[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.fileHashes[idx] = stringInternerIntern(this.internerPtr, stdBufDataPtr(hBuf), stdBufLen(hBuf));
    this.fileCount = idx + 1;
  }

  addLink(
    idPtr: usize,
    idLen: i32,
    valPtr: usize,
    valLen: i32,
    unitPtr: usize,
    unitLen: i32,
    status: ThreadLinkStatus
  ): void {
    if (this.linkCount >= this.linkCap) {
      let nc: i32 = this.linkCap * 2;
      let ni: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nu: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.linkCount; i += 1) {
        ni[i] = this.linkIds[i];
        nv[i] = this.linkValues[i];
        nu[i] = this.linkUnits[i];
        ns[i] = this.linkStatus[i];
      }
      this.linkIds = ni;
      this.linkValues = nv;
      this.linkUnits = nu;
      this.linkStatus = ns;
      this.linkCap = nc;
    }
    let idx: i32 = this.linkCount;
    this.linkIds[idx] = stringInternerIntern(this.internerPtr, idPtr, idLen);
    this.linkValues[idx] = stringInternerIntern(this.internerPtr, valPtr, valLen);
    this.linkUnits[idx] = stringInternerIntern(this.internerPtr, unitPtr, unitLen);
    this.linkStatus[idx] = status as i32;
    this.linkCount = idx + 1;
    if (status == ThreadLinkStatus.Unsat) this.overallStatus = ThreadLinkStatus.Unsat;
  }

  finalize(): void {
    // Sort file entries lexicographically by fileName and compute deterministic workspaceHash
    for (let i: i32 = 0; i < this.fileCount; i += 1) {
      for (let j: i32 = i + 1; j < this.fileCount; j += 1) {
        let a: i32 = this.fileNames[i];
        let b: i32 = this.fileNames[j];
        if (cmpLex(stringInternerPtr(this.internerPtr, a), stringInternerLen(this.internerPtr, a),
                   stringInternerPtr(this.internerPtr, b), stringInternerLen(this.internerPtr, b)) > 0) {
          this.fileNames[i] = b; this.fileNames[j] = a;
          let th: i32 = this.fileHashes[i]; this.fileHashes[i] = this.fileHashes[j]; this.fileHashes[j] = th;
        }
      }
    }
    let acc: StdBuf = stdBufNew(256);
    for (let i: i32 = 0; i < this.fileCount; i += 1) {
      if (i > 0) stdBufByte(acc, 10);
      stdBufSlice(acc, stringInternerPtr(this.internerPtr, this.fileNames[i]), stringInternerLen(this.internerPtr, this.fileNames[i]));
      stdBufByte(acc, 0);
      stdBufSlice(acc, stringInternerPtr(this.internerPtr, this.fileHashes[i]), stringInternerLen(this.internerPtr, this.fileHashes[i]));
    }
    let wHash: StdBuf = stdBufNew(32);
    hashHex64Into(stdBufDataPtr(acc), stdBufLen(acc), wHash);
    this.workspaceHashId = stringInternerIntern(this.internerPtr, stdBufDataPtr(wHash), stdBufLen(wHash));
  }

  diffAgainst(current: ptr<ThreadLockfile>): ThreadLockfileDiff {
    let added: i32 = 0;
    let removed: i32 = 0;
    let changed: i32 = 0;
    let regressed: i32 = 0;
    let fileDiffs: i32 = 0;

    // Compare file hashes
    for (let i: i32 = 0; i < current.fileCount; i += 1) {
      let fnP: usize = stringInternerPtr(current.internerPtr, current.fileNames[i]);
      let fnL: i32 = stringInternerLen(current.internerPtr, current.fileNames[i]);
      let fhP: usize = stringInternerPtr(current.internerPtr, current.fileHashes[i]);
      let fhL: i32 = stringInternerLen(current.internerPtr, current.fileHashes[i]);
      let found: bool = false;
      for (let j: i32 = 0; j < this.fileCount; j += 1) {
        let bP: usize = stringInternerPtr(this.internerPtr, this.fileNames[j]);
        let bL: i32 = stringInternerLen(this.internerPtr, this.fileNames[j]);
        if (cmpLex(fnP, fnL, bP, bL) == 0) {
          found = true;
          let bhP: usize = stringInternerPtr(this.internerPtr, this.fileHashes[j]);
          let bhL: i32 = stringInternerLen(this.internerPtr, this.fileHashes[j]);
          if (cmpLex(fhP, fhL, bhP, bhL) != 0) fileDiffs += 1;
          break;
        }
      }
      if (!found) fileDiffs += 1;
    }
    for (let j: i32 = 0; j < this.fileCount; j += 1) {
      let bP: usize = stringInternerPtr(this.internerPtr, this.fileNames[j]);
      let bL: i32 = stringInternerLen(this.internerPtr, this.fileNames[j]);
      let found: bool = false;
      for (let i: i32 = 0; i < current.fileCount; i += 1) {
        let fnP: usize = stringInternerPtr(current.internerPtr, current.fileNames[i]);
        let fnL: i32 = stringInternerLen(current.internerPtr, current.fileNames[i]);
        if (cmpLex(fnP, fnL, bP, bL) == 0) { found = true; break; }
      }
      if (!found) fileDiffs += 1;
    }

    // Compare links
    for (let i: i32 = 0; i < current.linkCount; i += 1) {
      let idP: usize = stringInternerPtr(current.internerPtr, current.linkIds[i]);
      let idL: i32 = stringInternerLen(current.internerPtr, current.linkIds[i]);
      let found: bool = false;
      for (let j: i32 = 0; j < this.linkCount; j += 1) {
        let bIdP: usize = stringInternerPtr(this.internerPtr, this.linkIds[j]);
        let bIdL: i32 = stringInternerLen(this.internerPtr, this.linkIds[j]);
        if (cmpLex(idP, idL, bIdP, bIdL) == 0) {
          found = true;
          let curV: usize = stringInternerPtr(current.internerPtr, current.linkValues[i]);
          let curVL: i32 = stringInternerLen(current.internerPtr, current.linkValues[i]);
          let basV: usize = stringInternerPtr(this.internerPtr, this.linkValues[j]);
          let basVL: i32 = stringInternerLen(this.internerPtr, this.linkValues[j]);
          if (cmpLex(curV, curVL, basV, basVL) != 0 || current.linkStatus[i] != this.linkStatus[j]) {
            changed += 1;
            if (this.linkStatus[j] != (ThreadLinkStatus.Unsat as i32) &&
                current.linkStatus[i] == (ThreadLinkStatus.Unsat as i32)) {
              regressed += 1;
            }
          }
          break;
        }
      }
      if (!found) {
        added += 1;
        if (current.linkStatus[i] == (ThreadLinkStatus.Unsat as i32)) regressed += 1;
      }
    }
    for (let j: i32 = 0; j < this.linkCount; j += 1) {
      let bIdP: usize = stringInternerPtr(this.internerPtr, this.linkIds[j]);
      let bIdL: i32 = stringInternerLen(this.internerPtr, this.linkIds[j]);
      let found: bool = false;
      for (let i: i32 = 0; i < current.linkCount; i += 1) {
        let idP: usize = stringInternerPtr(current.internerPtr, current.linkIds[i]);
        let idL: i32 = stringInternerLen(current.internerPtr, current.linkIds[i]);
        if (cmpLex(idP, idL, bIdP, bIdL) == 0) { found = true; break; }
      }
      if (!found) removed += 1;
    }

    return ThreadLockfileDiff {
      isClean: added == 0 && removed == 0 && changed == 0 && fileDiffs == 0,
      addedCount: added,
      removedCount: removed,
      changedCount: changed,
      regressedToUnsatCount: regressed,
      fileHashChangeCount: fileDiffs,
    };
  }
}

export struct WhatIfRequirementImpact {
  reqIdx: i32;
  beforePassed: bool;
  afterPassed: bool;
  flip: WhatIfFlip;
  marginBefore: f64;
  marginAfter: f64;
}

// Non-mutating parameter What-If & finite-difference sensitivity analyzer over linear requirement constraints
export struct WhatIfAnalyzer {
  paramCount: i32;
  paramVals: ptr<f64>;
  reqCount: i32;
  reqTargetParam: ptr<i32>;
  reqSense: ptr<i32>; // 0: <= limit, 1: >= limit
  reqScale: ptr<f64>; // evaluated metric = scale * param[target] + bias
  reqBias: ptr<f64>;
  reqLimit: ptr<f64>;

  create(maxParams: i32, maxReqs: i32): ptr<WhatIfAnalyzer> {
    let w: ptr<WhatIfAnalyzer> = stdAlloc(sizeof(WhatIfAnalyzer) as i32) as ptr<WhatIfAnalyzer>;
    let mp: i32 = maxParams if maxParams > 8 else 32;
    let mr: i32 = maxReqs if maxReqs > 8 else 32;
    w.paramCount = 0;
    w.paramVals = stdAlloc(mp * 8) as ptr<f64>;
    w.reqCount = 0;
    w.reqTargetParam = stdAlloc(mr * 4) as ptr<i32>;
    w.reqSense = stdAlloc(mr * 4) as ptr<i32>;
    w.reqScale = stdAlloc(mr * 8) as ptr<f64>;
    w.reqBias = stdAlloc(mr * 8) as ptr<f64>;
    w.reqLimit = stdAlloc(mr * 8) as ptr<f64>;
    return w;
  }

  addParam(val: f64): i32 {
    let id: i32 = this.paramCount;
    this.paramVals[id] = val;
    this.paramCount = id + 1;
    return id;
  }

  addRequirement(
    paramIdx: i32,
    sense: ConstraintSense,
    scale: f64,
    bias: f64,
    limit: f64
  ): i32 {
    let id: i32 = this.reqCount;
    this.reqTargetParam[id] = paramIdx;
    this.reqSense[id] = sense as i32;
    this.reqScale[id] = scale;
    this.reqBias[id] = bias;
    this.reqLimit[id] = limit;
    this.reqCount = id + 1;
    return id;
  }

  evalMargin(reqIdx: i32, paramVal: f64): f64 {
    let metric: f64 = this.reqScale[reqIdx] * paramVal + this.reqBias[reqIdx];
    let lim: f64 = this.reqLimit[reqIdx];
    if (this.reqSense[reqIdx] == (ConstraintSense.SenseLe as i32)) return lim - metric;
    return metric - lim;
  }

  previewParameterChange(
    paramIdx: i32,
    newVal: f64,
    outImpacts: ptr<WhatIfRequirementImpact>
  ): i32 {
    let oldVal: f64 = this.paramVals[paramIdx];
    let cnt: i32 = 0;
    for (let r: i32 = 0; r < this.reqCount; r += 1) {
      if (this.reqTargetParam[r] != paramIdx) continue;
      let m0: f64 = this.evalMargin(r, oldVal);
      let m1: f64 = this.evalMargin(r, newVal);
      let p0: bool = m0 >= 0.0;
      let p1: bool = m1 >= 0.0;
      let fl: WhatIfFlip = WhatIfFlip.Unchanged;
      if (p0 && !p1) fl = WhatIfFlip.PassToFail;
      else if (!p0 && p1) fl = WhatIfFlip.FailToPass;
      outImpacts[cnt] = WhatIfRequirementImpact {
        reqIdx: r,
        beforePassed: p0,
        afterPassed: p1,
        flip: fl,
        marginBefore: m0,
        marginAfter: m1,
      };
      cnt += 1;
    }
    return cnt;
  }

  computeSensitivity(paramIdx: i32, reqIdx: i32, delta: f64): f64 {
    let base: f64 = this.paramVals[paramIdx];
    let h: f64 = delta if fabs(delta) > 1.0e-12 else fmax(1.0e-5, fabs(base) * 1.0e-4);
    let mPlus: f64 = this.evalMargin(reqIdx, base + h);
    let mMinus: f64 = this.evalMargin(reqIdx, base - h);
    return (mPlus - mMinus) / (2.0 * h);
  }
}

// ============================================================================
// 4. GD&T Tolerance Stack-Up, B-Rep Shape Refitter, & Two-Phase Simplex Reconciler
// ============================================================================

export struct StackContributor {
  partId: i32;
  direction: i32; // +1 or -1
  nominal: f64;
  tolerance: f64;
  cpk: f64;
}

export struct ToleranceStackResult {
  nominalClearance: f64;
  variation: f64;
  minClearance: f64;
  maxClearance: f64;
  isSatisfied: bool;
  violation: ToleranceViolation;
  topContributorIdx: i32;
  topContributorPct: f64;
}

export struct GdtStackAnalyzer {
  analyze(
    contributors: ptr<StackContributor>,
    n: i32,
    targetMin: f64,
    targetMax: f64,
    method: ToleranceMethod
  ): ToleranceStackResult {
    let nom: f64 = 0.0;
    let sumTol: f64 = 0.0;
    let sumTolSq: f64 = 0.0;
    let sumSigmaSq: f64 = 0.0;
    let topIdx: i32 = -1;
    let maxTol: f64 = -1.0;

    for (let i: i32 = 0; i < n; i += 1) {
      let c: StackContributor = contributors[i];
      let dir: f64 = 1.0 if c.direction >= 0 else -1.0;
      nom += dir * c.nominal;
      let t: f64 = fabs(c.tolerance);
      sumTol += t;
      sumTolSq += t * t;
      let cpk: f64 = c.cpk if c.cpk > 0.0 else 1.33;
      let sigma: f64 = t / (3.0 * cpk);
      sumSigmaSq += sigma * sigma;
      if (t > maxTol) {
        maxTol = t;
        topIdx = i;
      }
    }

    let variation: f64 = sumTol;
    switch (method) {
      WorstCase => { variation = sumTol; },
      Rss => { variation = sqrtF64(sumTolSq); },
      SixSigma => { variation = 3.0 * sqrtF64(sumSigmaSq); },
      _ => { variation = sumTol; }
    }

    let minClr: f64 = nom - variation;
    let maxClr: f64 = nom + variation;
    let viol: ToleranceViolation = ToleranceViolation.ViolNone;
    if (minClr < targetMin) viol = ToleranceViolation.ViolInterference;
    else if (maxClr > targetMax) viol = ToleranceViolation.ViolExcessivePlay;

    let pct: f64 = (maxTol / sumTol) * 100.0 if sumTol > 0.0 && topIdx >= 0 else 0.0;
    return ToleranceStackResult {
      nominalClearance: nom,
      variation: variation,
      minClearance: minClr,
      maxClearance: maxClr,
      isSatisfied: viol == ToleranceViolation.ViolNone,
      violation: viol,
      topContributorIdx: topIdx,
      topContributorPct: pct,
    };
  }
}

export struct SurfacePoint3D {
  x: f64;
  y: f64;
  z: f64;
}

export struct CylinderFitResult {
  centerU: f64;
  centerV: f64;
  radius: f64;
  residualRms: f64;
  nominalRadius: f64;
  deltaRadius: f64;
}

export struct WallThicknessFitResult {
  nominalThickness: f64;
  fittedThickness: f64;
  deltaThickness: f64;
  residualRms: f64;
}

export struct ShapeRefitEngine {
  // Kåsa algebraic circle fit over 3D morphed surface points projected onto XY, XZ, or YZ.
  fitCylinderRadius(
    points: ptr<SurfacePoint3D>,
    n: i32,
    nominalRadius: f64,
    plane: ProjectionPlane,
    pool: ptr<ScratchPool>
  ): CylinderFitResult {
    if (n < 3) {
      return CylinderFitResult {
        centerU: 0.0, centerV: 0.0, radius: nominalRadius,
        residualRms: 0.0, nominalRadius: nominalRadius, deltaRadius: 0.0,
      };
    }
    let pAlloc: ptr<ScratchPool> = pool if (pool as usize) != 0 else scratchPoolNew(4096);
    with (scratchScope(pAlloc)) {
      let uArr: ptr<f64> = pAlloc.allocF64(n);
      let vArr: ptr<f64> = pAlloc.allocF64(n);
      let su: f64 = 0.0; let sv: f64 = 0.0;
      let su2: f64 = 0.0; let sv2: f64 = 0.0; let suv: f64 = 0.0;
      let su3: f64 = 0.0; let sv3: f64 = 0.0; let su1v2: f64 = 0.0; let su2v1: f64 = 0.0;

      for (let i: i32 = 0; i < n; i += 1) {
        let pt: SurfacePoint3D = points[i];
        let u: f64 = pt.x;
        let v: f64 = pt.y;
        if (plane == ProjectionPlane.XZ) {
          v = pt.z;
        } else if (plane == ProjectionPlane.YZ) {
          u = pt.y;
          v = pt.z;
        }
        uArr[i] = u;
        vArr[i] = v;
        let u2: f64 = u * u;
        let v2: f64 = v * v;
        su += u; sv += v;
        su2 += u2; sv2 += v2; suv += u * v;
        su3 += u2 * u; sv3 += v2 * v;
        su1v2 += u * v2; su2v1 += u2 * v;
      }

      let nf: f64 = n as f64;
      let uc: f64 = su / nf;
      let vc: f64 = sv / nf;
      let aMat: f64 = nf * su2 - su * su;
      let bMat: f64 = nf * suv - su * sv;
      let cMat: f64 = nf * sv2 - sv * sv;
      let dRhs: f64 = 0.5 * (nf * (su3 + su1v2) - su * (su2 + sv2));
      let eRhs: f64 = 0.5 * (nf * (su2v1 + sv3) - sv * (su2 + sv2));
      let denom: f64 = aMat * cMat - bMat * bMat;
      if (fabs(denom) > 1.0e-12) {
        uc = (dRhs * cMat - bMat * eRhs) / denom;
        vc = (aMat * eRhs - bMat * dRhs) / denom;
      }

      let sumR: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let du: f64 = uArr[i] - uc;
        let dv: f64 = vArr[i] - vc;
        sumR += sqrtF64(du * du + dv * dv);
      }
      let rFit: f64 = sumR / nf;

      let sumSq: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let du: f64 = uArr[i] - uc;
        let dv: f64 = vArr[i] - vc;
        let diff: f64 = sqrtF64(du * du + dv * dv) - rFit;
        sumSq += diff * diff;
      }
      let rms: f64 = sqrtF64(sumSq / nf);

      return CylinderFitResult {
        centerU: uc,
        centerV: vc,
        radius: rFit,
        residualRms: rms,
        nominalRadius: nominalRadius,
        deltaRadius: rFit - nominalRadius,
      };
    }
    return CylinderFitResult {
      centerU: 0.0, centerV: 0.0, radius: nominalRadius,
      residualRms: 0.0, nominalRadius: nominalRadius, deltaRadius: 0.0,
    };
  }

  fitWallThickness(
    innerPts: ptr<SurfacePoint3D>,
    outerPts: ptr<SurfacePoint3D>,
    n: i32,
    nominalThickness: f64
  ): WallThicknessFitResult {
    if (n <= 0) {
      return WallThicknessFitResult {
        nominalThickness: nominalThickness, fittedThickness: nominalThickness,
        deltaThickness: 0.0, residualRms: 0.0,
      };
    }
    let nf: f64 = n as f64;
    let sumT: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let p0: SurfacePoint3D = innerPts[i];
      let p1: SurfacePoint3D = outerPts[i];
      let dx: f64 = p1.x - p0.x;
      let dy: f64 = p1.y - p0.y;
      let dz: f64 = p1.z - p0.z;
      sumT += sqrtF64(dx * dx + dy * dy + dz * dz);
    }
    let tFit: f64 = sumT / nf;
    let sumSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let p0: SurfacePoint3D = innerPts[i];
      let p1: SurfacePoint3D = outerPts[i];
      let dx: f64 = p1.x - p0.x;
      let dy: f64 = p1.y - p0.y;
      let dz: f64 = p1.z - p0.z;
      let diff: f64 = sqrtF64(dx * dx + dy * dy + dz * dz) - tFit;
      sumSq += diff * diff;
    }
    return WallThicknessFitResult {
      nominalThickness: nominalThickness,
      fittedThickness: tFit,
      deltaThickness: tFit - nominalThickness,
      residualRms: sqrtF64(sumSq / nf),
    };
  }

  emitWritebackPatch(
    paramPtr: usize,
    paramLen: i32,
    optimizedVal: f64,
    outScadBuf: usize,
    outSysmlBuf: usize
  ): void {
    stdBufSlice(outScadBuf, paramPtr, paramLen);
    stdBufStr(outScadBuf, " = " as ptr<u8>);
    bufPushF64Fixed(outScadBuf, optimizedVal, 4);
    stdBufStr(outScadBuf, "; // Refit by ModelScript\n" as ptr<u8>);

    stdBufStr(outSysmlBuf, "attribute def " as ptr<u8>);
    stdBufSlice(outSysmlBuf, paramPtr, paramLen);
    stdBufStr(outSysmlBuf, " : Real = " as ptr<u8>);
    bufPushF64Fixed(outSysmlBuf, optimizedVal, 4);
    stdBufStr(outSysmlBuf, ";\n" as ptr<u8>);
  }
}

// Two-Phase Simplex Multi-Domain Parameter Conflict Reconciler
export struct PhysicsSimplexReconciler {
  pool: ptr<ScratchPool>;
  paramCount: i32;
  paramCap: i32;
  lb: ptr<f64>;
  ub: ptr<f64>;

  propCount: i32;
  propCap: i32;
  propParam: ptr<i32>;
  propVal: ptr<f64>;
  propWeight: ptr<f64>;

  conCount: i32;
  conCap: i32;
  conSense: ptr<i32>;
  conRhs: ptr<f64>;
  conCoeffs: ptr<f64>; // conCount * maxParams

  create(pool: ptr<ScratchPool>): ptr<PhysicsSimplexReconciler> {
    let r: ptr<PhysicsSimplexReconciler> = stdAlloc(sizeof(PhysicsSimplexReconciler) as i32) as ptr<PhysicsSimplexReconciler>;
    r.pool = pool if (pool as usize) != 0 else scratchPoolNew(32768);
    r.paramCount = 0; r.paramCap = 16;
    r.lb = stdAlloc(r.paramCap * 8) as ptr<f64>;
    r.ub = stdAlloc(r.paramCap * 8) as ptr<f64>;

    r.propCount = 0; r.propCap = 64;
    r.propParam = stdAlloc(r.propCap * 4) as ptr<i32>;
    r.propVal = stdAlloc(r.propCap * 8) as ptr<f64>;
    r.propWeight = stdAlloc(r.propCap * 8) as ptr<f64>;

    r.conCount = 0; r.conCap = 32;
    r.conSense = stdAlloc(r.conCap * 4) as ptr<i32>;
    r.conRhs = stdAlloc(r.conCap * 8) as ptr<f64>;
    r.conCoeffs = stdAlloc(r.conCap * r.paramCap * 8) as ptr<f64>;
    return r;
  }

  addParameter(minBound: f64, maxBound: f64): ReconcileParamId {
    if (this.paramCount >= this.paramCap) return -1 as ReconcileParamId;
    let id: i32 = this.paramCount;
    this.lb[id] = minBound;
    this.ub[id] = maxBound;
    this.paramCount = id + 1;
    return id as ReconcileParamId;
  }

  addProposal(paramId: ReconcileParamId, value: f64, weight: f64): void {
    if (this.propCount >= this.propCap) {
      let nc: i32 = this.propCap * 2;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nw: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.propCount; i += 1) {
        np[i] = this.propParam[i];
        nv[i] = this.propVal[i];
        nw[i] = this.propWeight[i];
      }
      this.propParam = np;
      this.propVal = nv;
      this.propWeight = nw;
      this.propCap = nc;
    }
    let idx: i32 = this.propCount;
    this.propParam[idx] = paramId as i32;
    this.propVal[idx] = value;
    this.propWeight[idx] = weight if weight > 0.0 else 1.0;
    this.propCount = idx + 1;
  }

  addConstraint(
    sense: ConstraintSense,
    coeffs: ptr<f64>,
    rhs: f64
  ): void {
    if (this.conCount >= this.conCap) return;
    let idx: i32 = this.conCount;
    this.conSense[idx] = sense as i32;
    this.conRhs[idx] = rhs;
    let base: i32 = idx * this.paramCap;
    for (let j: i32 = 0; j < this.paramCount; j += 1) {
      this.conCoeffs[base + j] = coeffs[j];
    }
    this.conCount = idx + 1;
  }

  solve(
    outValues: ptr<f64>,
    outTotalWeightedDev: ptr<f64>
  ): ReconcileStatus {
    let nP: i32 = this.paramCount;
    if (nP == 0) {
      outTotalWeightedDev[0] = 0.0;
      return ReconcileStatus.Optimal;
    }
    for (let i: i32 = 0; i < nP; i += 1) {
      if (this.lb[i] > this.ub[i]) return ReconcileStatus.Infeasible;
    }

    // Build rows:
    //   1) Proposal equality rows: x'_i - d^+ + d^- = p - lb[i]
    //   2) Parameter upper bounds: x'_i <= ub[i] - lb[i]
    //   3) User linear constraints shifted by lb
    let nProps: i32 = this.propCount;
    let numStruct: i32 = nP + nProps * 2;
    let numRows: i32 = nProps + nP + this.conCount;

    with (scratchScope(this.pool)) {
      let rowType: ptr<i32> = this.pool.allocI32(numRows); // 0 = eq, 1 = le
      let rowRhs: ptr<f64> = this.pool.allocF64(numRows);
      let rowMat: ptr<f64> = this.pool.allocF64(numRows * numStruct);
      for (let i: i32 = 0; i < numRows * numStruct; i += 1) rowMat[i] = 0.0;

      // 1. Proposal rows
      for (let d: i32 = 0; d < nProps; d += 1) {
        let pIdx: i32 = this.propParam[d];
        let posCol: i32 = nP + d * 2;
        let negCol: i32 = posCol + 1;
        rowType[d] = 0;
        rowRhs[d] = this.propVal[d] - this.lb[pIdx];
        rowMat[d * numStruct + pIdx] = 1.0;
        rowMat[d * numStruct + posCol] = -1.0;
        rowMat[d * numStruct + negCol] = 1.0;
      }

      // 2. Upper bound rows
      for (let i: i32 = 0; i < nP; i += 1) {
        let r: i32 = nProps + i;
        rowType[r] = 1;
        rowRhs[r] = this.ub[i] - this.lb[i];
        rowMat[r * numStruct + i] = 1.0;
      }

      // 3. Linear constraints
      for (let c: i32 = 0; c < this.conCount; c += 1) {
        let r: i32 = nProps + nP + c;
        let base: i32 = c * this.paramCap;
        let shift: f64 = 0.0;
        for (let j: i32 = 0; j < nP; j += 1) shift += this.conCoeffs[base + j] * this.lb[j];
        let effRhs: f64 = this.conRhs[c] - shift;
        let sense: i32 = this.conSense[c];
        if (sense == (ConstraintSense.SenseGe as i32)) {
          rowType[r] = 1;
          rowRhs[r] = -effRhs;
          for (let j: i32 = 0; j < nP; j += 1) rowMat[r * numStruct + j] = -this.conCoeffs[base + j];
        } else {
          rowType[r] = 0 if sense == (ConstraintSense.SenseEq as i32) else 1;
          rowRhs[r] = effRhs;
          for (let j: i32 = 0; j < nP; j += 1) rowMat[r * numStruct + j] = this.conCoeffs[base + j];
        }
      }

      // Count slacks & artificials
      let nSlack: i32 = 0;
      let nArt: i32 = 0;
      let needsArt: ptr<i32> = this.pool.allocI32(numRows);
      for (let r: i32 = 0; r < numRows; r += 1) {
        if (rowType[r] == 1) {
          nSlack += 1;
          if (rowRhs[r] >= -1.0e-9) {
            needsArt[r] = 0;
          } else {
            nArt += 1;
            needsArt[r] = 1;
          }
        } else {
          nArt += 1;
          needsArt[r] = 1;
        }
      }

      let nCols: i32 = numStruct + nSlack + nArt;
      let totCols: i32 = nCols + 1;
      let totRows: i32 = numRows + 1;
      let tab: ptr<f64> = this.pool.allocF64(totRows * totCols);
      let basic: ptr<i32> = this.pool.allocI32(numRows);
      for (let i: i32 = 0; i < totRows * totCols; i += 1) tab[i] = 0.0;

      let curSlack: i32 = numStruct;
      let curArt: i32 = numStruct + nSlack;
      for (let r: i32 = 0; r < numRows; r += 1) {
        let sign: f64 = 1.0;
        let rhs: f64 = rowRhs[r];
        if (rowType[r] == 1) {
          if (rhs >= -1.0e-9) {
            for (let c: i32 = 0; c < numStruct; c += 1) tab[r * totCols + c] = rowMat[r * numStruct + c];
            tab[r * totCols + curSlack] = 1.0;
            tab[r * totCols + nCols] = rhs if rhs > 0.0 else 0.0;
            basic[r] = curSlack;
            curSlack += 1;
          } else {
            sign = -1.0;
            rhs = -rhs;
            for (let c: i32 = 0; c < numStruct; c += 1) tab[r * totCols + c] = sign * rowMat[r * numStruct + c];
            tab[r * totCols + curSlack] = -1.0;
            curSlack += 1;
            tab[r * totCols + curArt] = 1.0;
            tab[r * totCols + nCols] = rhs;
            basic[r] = curArt;
            curArt += 1;
          }
        } else {
          if (rhs < -1.0e-9) {
            sign = -1.0;
            rhs = -rhs;
          }
          for (let c: i32 = 0; c < numStruct; c += 1) tab[r * totCols + c] = sign * rowMat[r * numStruct + c];
          tab[r * totCols + curArt] = 1.0;
          tab[r * totCols + nCols] = rhs if rhs > 0.0 else 0.0;
          basic[r] = curArt;
          curArt += 1;
        }
      }

      let nEligible: i32 = numStruct + nSlack;
      let maxIters: i32 = numRows * nCols * 2;
      if (maxIters < 500) maxIters = 500;

      // Phase I: minimize sum of artificial variables
      if (nArt > 0) {
        for (let r: i32 = 0; r < numRows; r += 1) {
          if (needsArt[r] != 0) {
            for (let c: i32 = 0; c < nEligible; c += 1) {
              tab[numRows * totCols + c] -= tab[r * totCols + c];
            }
            tab[numRows * totCols + nCols] -= tab[r * totCols + nCols];
          }
        }
        let conv1: bool = false;
        for (let it: i32 = 0; it < maxIters; it += 1) {
          let useBland: bool = it > 100;
          let enterCol: i32 = -1;
          let minCost: f64 = -1.0e-9;
          for (let c: i32 = 0; c < nEligible; c += 1) {
            let v: f64 = tab[numRows * totCols + c];
            if (v < -1.0e-9) {
              if (useBland) { enterCol = c; break; }
              if (v < minCost) { minCost = v; enterCol = c; }
            }
          }
          if (enterCol < 0) { conv1 = true; break; }
          let leaveRow: i32 = -1;
          let minRatio: f64 = 1.0e300;
          for (let r: i32 = 0; r < numRows; r += 1) {
            let a: f64 = tab[r * totCols + enterCol];
            if (a > 1.0e-9) {
              let rhsV: f64 = tab[r * totCols + nCols];
              let ratio: f64 = (rhsV if rhsV > 0.0 else 0.0) / a;
              if (ratio < minRatio - 1.0e-12) {
                minRatio = ratio;
                leaveRow = r;
              } else if (fabs(ratio - minRatio) <= 1.0e-12 && leaveRow >= 0) {
                if (basic[r] < basic[leaveRow]) {
                  minRatio = ratio;
                  leaveRow = r;
                }
              }
            }
          }
          if (leaveRow < 0) { conv1 = true; break; }
          simplexPivot(tab, basic, numRows, totCols, leaveRow, enterCol);
        }
        if (!conv1) return ReconcileStatus.IterationLimit;
        if (tab[numRows * totCols + nCols] < -1.0e-5) return ReconcileStatus.Infeasible;

        // Drive degenerate artificials out of basis
        for (let r: i32 = 0; r < numRows; r += 1) {
          if (basic[r] >= nEligible) {
            if (fabs(tab[r * totCols + nCols]) <= 1.0e-5) tab[r * totCols + nCols] = 0.0;
            for (let c: i32 = 0; c < nEligible; c += 1) {
              if (fabs(tab[r * totCols + c]) > 1.0e-9) {
                simplexPivot(tab, basic, numRows, totCols, r, c);
                break;
              }
            }
          }
        }
      }

      // Phase II: minimize weighted L1 deviation
      for (let c: i32 = 0; c <= nCols; c += 1) tab[numRows * totCols + c] = 0.0;
      for (let d: i32 = 0; d < nProps; d += 1) {
        let posCol: i32 = nP + d * 2;
        let negCol: i32 = posCol + 1;
        tab[numRows * totCols + posCol] = this.propWeight[d];
        tab[numRows * totCols + negCol] = this.propWeight[d];
      }
      for (let r: i32 = 0; r < numRows; r += 1) {
        let bc: i32 = basic[r];
        let coef: f64 = tab[numRows * totCols + bc];
        if (fabs(coef) > 1.0e-12) {
          for (let c: i32 = 0; c <= nCols; c += 1) {
            tab[numRows * totCols + c] -= coef * tab[r * totCols + c];
          }
        }
      }

      let conv2: bool = false;
      for (let it: i32 = 0; it < maxIters; it += 1) {
        let useBland: bool = it > 100;
        let enterCol: i32 = -1;
        let minCost: f64 = -1.0e-9;
        for (let c: i32 = 0; c < nEligible; c += 1) {
          let v: f64 = tab[numRows * totCols + c];
          if (v < -1.0e-9) {
            if (useBland) { enterCol = c; break; }
            if (v < minCost) { minCost = v; enterCol = c; }
          }
        }
        if (enterCol < 0) { conv2 = true; break; }
        let leaveRow: i32 = -1;
        let minRatio: f64 = 1.0e300;
        for (let r: i32 = 0; r < numRows; r += 1) {
          let a: f64 = tab[r * totCols + enterCol];
          if (a > 1.0e-9) {
            let rhsV: f64 = tab[r * totCols + nCols];
            let ratio: f64 = (rhsV if rhsV > 0.0 else 0.0) / a;
            if (ratio < minRatio - 1.0e-12) {
              minRatio = ratio;
              leaveRow = r;
            } else if (fabs(ratio - minRatio) <= 1.0e-12 && leaveRow >= 0) {
              if (basic[r] < basic[leaveRow]) {
                minRatio = ratio;
                leaveRow = r;
              }
            }
          }
        }
        if (leaveRow < 0) return ReconcileStatus.Unbounded;
        simplexPivot(tab, basic, numRows, totCols, leaveRow, enterCol);
      }
      if (!conv2) return ReconcileStatus.IterationLimit;

      for (let i: i32 = 0; i < nP; i += 1) outValues[i] = this.lb[i];
      for (let r: i32 = 0; r < numRows; r += 1) {
        let col: i32 = basic[r];
        if (col >= 0 && col < nP) {
          let sv: f64 = tab[r * totCols + nCols];
          if (sv < 0.0) sv = 0.0;
          let v: f64 = this.lb[col] + sv;
          if (v < this.lb[col]) v = this.lb[col];
          if (v > this.ub[col]) v = this.ub[col];
          outValues[col] = v;
        }
      }
      let obj: f64 = -tab[numRows * totCols + nCols];
      outTotalWeightedDev[0] = obj if obj > 0.0 else 0.0;
      return ReconcileStatus.Optimal;
    }
    return ReconcileStatus.Infeasible;
  }
}

@no_gc
function simplexPivot(tab: ptr<f64>, basic: ptr<i32>, numRows: i32, totCols: i32, leaveRow: i32, enterCol: i32): void {
  let piv: f64 = tab[leaveRow * totCols + enterCol];
  for (let c: i32 = 0; c < totCols; c += 1) {
    tab[leaveRow * totCols + c] = tab[leaveRow * totCols + c] / piv;
  }
  for (let r: i32 = 0; r <= numRows; r += 1) {
    if (r == leaveRow) continue;
    let factor: f64 = tab[r * totCols + enterCol];
    if (fabs(factor) > 1.0e-15) {
      for (let c: i32 = 0; c < totCols; c += 1) {
        tab[r * totCols + c] -= factor * tab[leaveRow * totCols + c];
      }
    }
  }
  basic[leaveRow] = enterCol;
}

// ============================================================================
// 5. Standalone HTML Verification Dashboard Reporter (util/html_reporter.ts)
// ============================================================================

function bufPushHtmlEscaped(buf: usize, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch == 38) stdBufStr(buf, "&amp;" as ptr<u8>);
    else if (ch == 60) stdBufStr(buf, "&lt;" as ptr<u8>);
    else if (ch == 62) stdBufStr(buf, "&gt;" as ptr<u8>);
    else if (ch == 34) stdBufStr(buf, "&quot;" as ptr<u8>);
    else if (ch == 39) stdBufStr(buf, "&#039;" as ptr<u8>);
    else stdBufByte(buf, ch);
  }
}

export struct HtmlReporter {
  internerPtr: usize;
  titleId: i32;
  targetId: i32;
  timestampId: i32;

  stageCount: i32;
  stageCap: i32;
  stageNames: ptr<i32>;
  stagePassed: ptr<i32>;
  stageCertified: ptr<i32>;
  stageDurationMs: ptr<f64>;
  stageSummaries: ptr<i32>;

  violCount: i32;
  violCap: i32;
  violStageIdx: ptr<i32>;
  violMsgs: ptr<i32>;
  violStandards: ptr<i32>;
  violMargins: ptr<f64>;

  create(
    titlePtr: usize,
    titleLen: i32,
    targetPtr: usize,
    targetLen: i32,
    tsPtr: usize,
    tsLen: i32
  ): ptr<HtmlReporter> {
    let h: ptr<HtmlReporter> = stdAlloc(sizeof(HtmlReporter) as i32) as ptr<HtmlReporter>;
    h.internerPtr = stringInternerNew(0, 128, 8192);
    h.titleId = stringInternerIntern(h.internerPtr, titlePtr, titleLen);
    h.targetId = stringInternerIntern(h.internerPtr, targetPtr, targetLen);
    h.timestampId = stringInternerIntern(h.internerPtr, tsPtr, tsLen);

    h.stageCount = 0; h.stageCap = 32;
    h.stageNames = stdAlloc(h.stageCap * 4) as ptr<i32>;
    h.stagePassed = stdAlloc(h.stageCap * 4) as ptr<i32>;
    h.stageCertified = stdAlloc(h.stageCap * 4) as ptr<i32>;
    h.stageDurationMs = stdAlloc(h.stageCap * 8) as ptr<f64>;
    h.stageSummaries = stdAlloc(h.stageCap * 4) as ptr<i32>;

    h.violCount = 0; h.violCap = 64;
    h.violStageIdx = stdAlloc(h.violCap * 4) as ptr<i32>;
    h.violMsgs = stdAlloc(h.violCap * 4) as ptr<i32>;
    h.violStandards = stdAlloc(h.violCap * 4) as ptr<i32>;
    h.violMargins = stdAlloc(h.violCap * 8) as ptr<f64>;
    return h;
  }

  addStage(
    namePtr: usize,
    nameLen: i32,
    passed: bool,
    certified: bool,
    durationMs: f64,
    summaryPtr: usize,
    summaryLen: i32
  ): i32 {
    if (this.stageCount >= this.stageCap) {
      let nc: i32 = this.stageCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nce: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nd: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.stageCount; i += 1) {
        nn[i] = this.stageNames[i];
        np[i] = this.stagePassed[i];
        nce[i] = this.stageCertified[i];
        nd[i] = this.stageDurationMs[i];
        ns[i] = this.stageSummaries[i];
      }
      this.stageNames = nn;
      this.stagePassed = np;
      this.stageCertified = nce;
      this.stageDurationMs = nd;
      this.stageSummaries = ns;
      this.stageCap = nc;
    }
    let idx: i32 = this.stageCount;
    this.stageNames[idx] = stringInternerIntern(this.internerPtr, namePtr, nameLen);
    this.stagePassed[idx] = 1 if passed else 0;
    this.stageCertified[idx] = 1 if certified else 0;
    this.stageDurationMs[idx] = durationMs;
    this.stageSummaries[idx] = stringInternerIntern(this.internerPtr, summaryPtr, summaryLen);
    this.stageCount = idx + 1;
    return idx;
  }

  addViolation(
    stageIdx: i32,
    stdPtr: usize,
    stdLen: i32,
    msgPtr: usize,
    msgLen: i32,
    margin: f64
  ): void {
    if (this.violCount >= this.violCap) {
      let nc: i32 = this.violCap * 2;
      let nsi: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nms: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nst: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nma: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.violCount; i += 1) {
        nsi[i] = this.violStageIdx[i];
        nms[i] = this.violMsgs[i];
        nst[i] = this.violStandards[i];
        nma[i] = this.violMargins[i];
      }
      this.violStageIdx = nsi;
      this.violMsgs = nms;
      this.violStandards = nst;
      this.violMargins = nma;
      this.violCap = nc;
    }
    let idx: i32 = this.violCount;
    this.violStageIdx[idx] = stageIdx;
    this.violStandards[idx] = stringInternerIntern(this.internerPtr, stdPtr, stdLen) if stdPtr != 0 && stdLen > 0 else -1;
    this.violMsgs[idx] = stringInternerIntern(this.internerPtr, msgPtr, msgLen);
    this.violMargins[idx] = margin;
    this.violCount = idx + 1;
  }

  generateHtml(outBuf: usize): void {
    let passedCnt: i32 = 0;
    let certCnt: i32 = 0;
    let failCnt: i32 = 0;
    let totalDur: f64 = 0.0;
    for (let i: i32 = 0; i < this.stageCount; i += 1) {
      if (this.stagePassed[i] != 0) passedCnt += 1;
      else failCnt += 1;
      if (this.stageCertified[i] != 0) certCnt += 1;
      totalDur += this.stageDurationMs[i];
    }
    let allPassed: bool = failCnt == 0;

    stdBufStr(outBuf, "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"UTF-8\">\n<title>" as ptr<u8>);
    bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.titleId), stringInternerLen(this.internerPtr, this.titleId));
    stdBufStr(outBuf, "</title>\n<style>:root{--bg:#0f141c;--card:#1a2230;--text:#e2e8f0;--pass:#10b981;--cert:#3b82f6;--fail:#ef4444}body{background:var(--bg);color:var(--text);font-family:sans-serif;padding:2rem}.kpi-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:1rem;margin:1.5rem 0}.kpi-card,.stage-card{background:var(--card);border:1px solid #2a3649;border-radius:8px;padding:1rem}.badge{padding:.25rem .5rem;border-radius:4px;font-weight:700}.badge-pass{color:var(--pass)}.badge-cert{color:var(--cert)}.badge-fail{color:var(--fail)}</style>\n</head>\n<body>\n" as ptr<u8>);

    stdBufStr(outBuf, "<div class=\"header\"><h1>" as ptr<u8>);
    bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.titleId), stringInternerLen(this.internerPtr, this.titleId));
    stdBufStr(outBuf, "</h1><div>Target: " as ptr<u8>);
    bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.targetId), stringInternerLen(this.internerPtr, this.targetId));
    stdBufStr(outBuf, " | Generated: " as ptr<u8>);
    bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.timestampId), stringInternerLen(this.internerPtr, this.timestampId));
    stdBufStr(outBuf, "</div><div class=\"overall-badge\">" as ptr<u8>);
    stdBufStr(outBuf, ("ALL CERTIFIED / PASSED" if allPassed else "VIOLATIONS DETECTED") as ptr<u8>);
    stdBufStr(outBuf, "</div></div>\n<div class=\"kpi-grid\">" as ptr<u8>);

    stdBufStr(outBuf, "<div class=\"kpi-card\"><div>Total Stages</div><div>" as ptr<u8>);
    stdBufI32(outBuf, this.stageCount);
    stdBufStr(outBuf, "</div></div><div class=\"kpi-card\"><div>Passed</div><div>" as ptr<u8>);
    stdBufI32(outBuf, passedCnt);
    stdBufStr(outBuf, "</div></div><div class=\"kpi-card\"><div>Certified</div><div>" as ptr<u8>);
    stdBufI32(outBuf, certCnt);
    stdBufStr(outBuf, "</div></div><div class=\"kpi-card\"><div>Violations</div><div>" as ptr<u8>);
    stdBufI32(outBuf, failCnt);
    stdBufStr(outBuf, "</div></div><div class=\"kpi-card\"><div>Duration (ms)</div><div>" as ptr<u8>);
    bufPushF64Fixed(outBuf, totalDur, 1);
    stdBufStr(outBuf, "</div></div></div>\n<div class=\"stages-container\">\n" as ptr<u8>);

    for (let i: i32 = 0; i < this.stageCount; i += 1) {
      let badgeCls: ptr<u8> = ("badge-fail" if this.stagePassed[i] == 0 else ("badge-cert" if this.stageCertified[i] != 0 else "badge-pass")) as ptr<u8>;
      let badgeTxt: ptr<u8> = ("FAILED" if this.stagePassed[i] == 0 else ("CERTIFIED" if this.stageCertified[i] != 0 else "PASSED")) as ptr<u8>;
      stdBufStr(outBuf, "<div class=\"stage-card\"><span class=\"badge " as ptr<u8>);
      stdBufStr(outBuf, badgeCls);
      stdBufStr(outBuf, "\">" as ptr<u8>);
      stdBufStr(outBuf, badgeTxt);
      stdBufStr(outBuf, "</span> <strong>" as ptr<u8>);
      bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.stageNames[i]), stringInternerLen(this.internerPtr, this.stageNames[i]));
      stdBufStr(outBuf, "</strong> (" as ptr<u8>);
      bufPushF64Fixed(outBuf, this.stageDurationMs[i], 1);
      stdBufStr(outBuf, " ms)<div>" as ptr<u8>);
      bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.stageSummaries[i]), stringInternerLen(this.internerPtr, this.stageSummaries[i]));
      stdBufStr(outBuf, "</div>" as ptr<u8>);

      for (let v: i32 = 0; v < this.violCount; v += 1) {
        if (this.violStageIdx[v] != i) continue;
        stdBufStr(outBuf, "<div class=\"violation-item\">" as ptr<u8>);
        if (this.violStandards[v] >= 0) {
          stdBufStr(outBuf, "[" as ptr<u8>);
          bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.violStandards[v]), stringInternerLen(this.internerPtr, this.violStandards[v]));
          stdBufStr(outBuf, "] " as ptr<u8>);
        }
        bufPushHtmlEscaped(outBuf, stringInternerPtr(this.internerPtr, this.violMsgs[v]), stringInternerLen(this.internerPtr, this.violMsgs[v]));
        stdBufStr(outBuf, " (margin: " as ptr<u8>);
        bufPushF64Fixed(outBuf, this.violMargins[v], 4);
        stdBufStr(outBuf, ")</div>" as ptr<u8>);
      }
      stdBufStr(outBuf, "</div>\n" as ptr<u8>);
    }
    stdBufStr(outBuf, "</div>\n</body>\n</html>\n" as ptr<u8>);
  }
}
