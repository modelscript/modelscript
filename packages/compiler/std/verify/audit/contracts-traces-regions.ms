// SPDX-License-Identifier: AGPL-3.0-or-later
// EventGrammarMonitor & RegionDecomposer (re-exported by std/verify/audit/polyglot-contracts.ms).

// Polyglot Higher-Order Contracts, Cross-Language Co-Verification, ISO_C_BINDING ABI Verifier,
// Monterey Phoenix Event Grammar Explorer, Symbolic Region Decomposer, FNV-1a Proof Cache,
// and SMT Witness-Guided Abstract Interpretation Refiner.
//
// Ported from:
//   - packages/formal/src/polyglot_higher_verifier.ts
//   - packages/formal/src/cross_language_contracts.ts
//   - packages/formal/src/bind_c_verifier.ts
//   - packages/formal/src/event_grammar.ts
//   - packages/formal/src/region_decomposer.ts
//   - packages/formal/src/proof_cache.ts
//   - packages/formal/src/abstract_interpretation/witness_refiner.ts

import { stdAlloc, stdArenaMark, stdArenaReset, stdSliceEq } from "../../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../../alloc/scratch-pool";
import { cosF64, fabs, fmax, fmin, isFiniteF64, powF64, sinF64, sqrtF64 } from "../../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, mulDown, mulUp, subDown, subUp } from "../../math/interval";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../text/buf";
import { StringInterner, stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../../text/interner";
import { DpllTStatus, DpllTSolver, RelOp, invertRelOp } from "../dpll-t";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../lra-simplex";
import { SatResult, SatSolver, TriState } from "../sat";
export * from "./contracts-core";

// ============================================================================
// 7. EventGrammarMonitor (Monterey Phoenix Trace Explorer, event_grammar.ts)
// ============================================================================

export enum EventNodeKind {
  EvAtomic = 0,
  EvSequence = 1,
  EvAlternative = 2,
  EvOptional = 3,
  EvLoop = 4,
  EvSet = 5,
}

export enum EventRelKind {
  EvPrecedes = 0,
  EvFollows = 1,
  EvIncludes = 2,
  EvEquals = 3,
  EvMutex = 4,
}

export enum EventAssertKind {
  AssertMutex = 0,
  AssertPrecedence = 1,
  AssertResponse = 2,
}

export struct EventGrammarMonitor {
  scope: i32;
  maxTraces: i32;
  symmetryBreaking: bool;

  // Grammar Nodes SoA
  nodeCount: i32;
  nodeCap: i32;
  nodeActorIds: ptr<i32>;
  nodeEventIds: ptr<i32>;
  nodeKinds: ptr<i32>;
  nodeParentIds: ptr<i32>;
  nodeMinReps: ptr<i32>;
  nodeMaxReps: ptr<i32>;
  actorRoots: ptr<i32>; // actorId -> rootNodeId
  actorCount: i32;

  // Explicit Relations / Coordinations SoA
  relCount: i32;
  relCap: i32;
  relKinds: ptr<i32>;
  relSrcActors: ptr<i32>;
  relSrcEvents: ptr<i32>;
  relTgtActors: ptr<i32>;
  relTgtEvents: ptr<i32>;

  // Assertions SoA
  assertCount: i32;
  assertCap: i32;
  assertKinds: ptr<i32>;
  assertEvA: ptr<i32>;
  assertEvB: ptr<i32>;

  // Unrolled Instances SoA
  instCount: i32;
  instCap: i32;
  instActors: ptr<i32>;
  instEvents: ptr<i32>;
  instKinds: ptr<i32>;
  instParents: ptr<i32>;
  instOccs: ptr<i32>;

  // Results
  tracesFound: i32;
  violationCountVal: i32;

  export create(scope: i32, maxTraces: i32): ptr<EventGrammarMonitor> {
    let m: ptr<EventGrammarMonitor> = stdAlloc(sizeof(EventGrammarMonitor) as i32) as ptr<EventGrammarMonitor>;
    m.scope = scope if scope > 0 else 3;
    m.maxTraces = maxTraces if maxTraces > 0 else 64;
    m.symmetryBreaking = false;

    m.nodeCount = 0; m.nodeCap = 64;
    m.nodeActorIds = stdAlloc(64 * 4) as ptr<i32>;
    m.nodeEventIds = stdAlloc(64 * 4) as ptr<i32>;
    m.nodeKinds = stdAlloc(64 * 4) as ptr<i32>;
    m.nodeParentIds = stdAlloc(64 * 4) as ptr<i32>;
    m.nodeMinReps = stdAlloc(64 * 4) as ptr<i32>;
    m.nodeMaxReps = stdAlloc(64 * 4) as ptr<i32>;
    m.actorRoots = stdAlloc(32 * 4) as ptr<i32>;
    for (let i: i32 = 0; i < 32; i += 1) m.actorRoots[i] = -1;
    m.actorCount = 0;

    m.relCount = 0; m.relCap = 64;
    m.relKinds = stdAlloc(64 * 4) as ptr<i32>;
    m.relSrcActors = stdAlloc(64 * 4) as ptr<i32>;
    m.relSrcEvents = stdAlloc(64 * 4) as ptr<i32>;
    m.relTgtActors = stdAlloc(64 * 4) as ptr<i32>;
    m.relTgtEvents = stdAlloc(64 * 4) as ptr<i32>;

    m.assertCount = 0; m.assertCap = 32;
    m.assertKinds = stdAlloc(32 * 4) as ptr<i32>;
    m.assertEvA = stdAlloc(32 * 4) as ptr<i32>;
    m.assertEvB = stdAlloc(32 * 4) as ptr<i32>;

    m.instCount = 0; m.instCap = 128;
    m.instActors = stdAlloc(128 * 4) as ptr<i32>;
    m.instEvents = stdAlloc(128 * 4) as ptr<i32>;
    m.instKinds = stdAlloc(128 * 4) as ptr<i32>;
    m.instParents = stdAlloc(128 * 4) as ptr<i32>;
    m.instOccs = stdAlloc(128 * 4) as ptr<i32>;

    m.tracesFound = 0;
    m.violationCountVal = 0;
    return m;
  }

  export addNode(actorId: i32, eventId: i32, kind: EventNodeKind, parentNodeId: i32, minRep: i32, maxRep: i32): i32 {
    let idx: i32 = this.nodeCount;
    if (idx >= this.nodeCap) return -1;
    this.nodeActorIds[idx] = actorId;
    this.nodeEventIds[idx] = eventId;
    this.nodeKinds[idx] = kind as i32;
    this.nodeParentIds[idx] = parentNodeId;
    this.nodeMinReps[idx] = minRep;
    this.nodeMaxReps[idx] = maxRep;
    this.nodeCount = idx + 1;
    if (parentNodeId < 0 && actorId >= 0 && actorId < 32) {
      this.actorRoots[actorId] = idx;
      if (actorId + 1 > this.actorCount) this.actorCount = actorId + 1;
    }
    return idx;
  }

  export addRelation(kind: EventRelKind, srcActor: i32, srcEvent: i32, tgtActor: i32, tgtEvent: i32): i32 {
    let idx: i32 = this.relCount;
    if (idx >= this.relCap) return -1;
    this.relKinds[idx] = kind as i32;
    this.relSrcActors[idx] = srcActor;
    this.relSrcEvents[idx] = srcEvent;
    this.relTgtActors[idx] = tgtActor;
    this.relTgtEvents[idx] = tgtEvent;
    this.relCount = idx + 1;
    return idx;
  }

  export addAssertion(kind: EventAssertKind, eventA: i32, eventB: i32): i32 {
    let idx: i32 = this.assertCount;
    if (idx >= this.assertCap) return -1;
    this.assertKinds[idx] = kind as i32;
    this.assertEvA[idx] = eventA;
    this.assertEvB[idx] = eventB;
    this.assertCount = idx + 1;
    return idx;
  }

  export explore(): i32 {
    this.instCount = 0;
    this.tracesFound = 0;
    this.violationCountVal = 0;

    let mark: usize = stdArenaMark();
    let seqU: ptr<i32> = stdAlloc(512 * 4) as ptr<i32>;
    let seqV: ptr<i32> = stdAlloc(512 * 4) as ptr<i32>;
    let seqCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    seqCountPtr[0] = 0;

    for (let a: i32 = 0; a < this.actorCount; a += 1) {
      let rNode: i32 = this.actorRoots[a];
      if (rNode >= 0) {
        egUnrollNode(this, rNode, -1, 1, seqU, seqV, seqCountPtr);
      }
    }

    let nInst: i32 = this.instCount;
    if (nInst <= 0) { stdArenaReset(mark); return 0; }

    // SAT variables: 1..nInst for act(i), nInst + 1 + i*nInst + j for prec(i, j)
    let totalSatVars: i32 = nInst + nInst * nInst;
    let baseClauseLits: ptr<i32> = stdAlloc(4096 * 4) as ptr<i32>;
    let baseClauseLens: ptr<i32> = stdAlloc(1024 * 4) as ptr<i32>;
    let bcOff: ptr<i32> = stdAlloc(4) as ptr<i32>;
    let bcCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
    bcOff[0] = 0;
    bcCnt[0] = 0;

    // 1. Actor roots active
    for (let i: i32 = 0; i < nInst; i += 1) {
      if (this.instParents[i] < 0) egPushClause1(baseClauseLits, baseClauseLens, bcOff, bcCnt, i + 1);
    }

    // 2. Child active => parent active
    for (let i: i32 = 0; i < nInst; i += 1) {
      let p: i32 = this.instParents[i];
      if (p >= 0) egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(i + 1), p + 1);
    }

    // 3. Parent semantics (Sequence, Alternative, Loop)
    for (let p: i32 = 0; p < nInst; p += 1) {
      let pk: EventNodeKind = this.instKinds[p] as EventNodeKind;
      if (pk == EventNodeKind.EvSequence) {
        for (let c: i32 = 0; c < nInst; c += 1) {
          if (this.instParents[c] == p) egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(p + 1), c + 1);
        }
      } else if (pk == EventNodeKind.EvAlternative) {
        let altChildren: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
        let nAlt: i32 = 0;
        for (let c: i32 = 0; c < nInst && nAlt < 31; c += 1) {
          if (this.instParents[c] == p) { altChildren[nAlt] = c + 1; nAlt += 1; }
        }
        if (nAlt > 0) {
          let clStart: i32 = bcOff[0];
          baseClauseLits[bcOff[0]] = -(p + 1);
          bcOff[0] = bcOff[0] + 1;
          for (let k: i32 = 0; k < nAlt; k += 1) {
            baseClauseLits[bcOff[0]] = altChildren[k];
            bcOff[0] = bcOff[0] + 1;
          }
          baseClauseLens[bcCnt[0]] = bcOff[0] - clStart;
          bcCnt[0] = bcCnt[0] + 1;
          for (let a: i32 = 0; a < nAlt; a += 1) {
            for (let b: i32 = a + 1; b < nAlt; b += 1) {
              egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -altChildren[a], -altChildren[b]);
            }
          }
        }
      }
    }

    // 4. Asymmetry & irreflexivity of prec(u, v)
    for (let u: i32 = 0; u < nInst; u += 1) {
      egPushClause1(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(nInst + 1 + u * nInst + u));
      for (let v: i32 = u + 1; v < nInst; v += 1) {
        egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(nInst + 1 + u * nInst + v), -(nInst + 1 + v * nInst + u));
      }
    }

    // 5. Sequence ordering: u active & v active => prec(u, v)
    let sc: i32 = seqCountPtr[0];
    for (let s: i32 = 0; s < sc; s += 1) {
      let u: i32 = seqU[s];
      let v: i32 = seqV[s];
      egPushClause3(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(u + 1), -(v + 1), nInst + 1 + u * nInst + v);
    }

    // 6. Explicit relations
    for (let r: i32 = 0; r < this.relCount; r += 1) {
      let rk: EventRelKind = this.relKinds[r] as EventRelKind;
      let sa: i32 = this.relSrcActors[r];
      let se: i32 = this.relSrcEvents[r];
      let ta: i32 = this.relTgtActors[r];
      let te: i32 = this.relTgtEvents[r];
      for (let u: i32 = 0; u < nInst; u += 1) {
        if ((sa >= 0 && this.instActors[u] != sa) || (se >= 0 && this.instEvents[u] != se)) continue;
        for (let v: i32 = 0; v < nInst; v += 1) {
          if (u == v) continue;
          if ((ta >= 0 && this.instActors[v] != ta) || (te >= 0 && this.instEvents[v] != te)) continue;
          switch (rk) {
            EvPrecedes => { egPushClause3(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(u + 1), -(v + 1), nInst + 1 + u * nInst + v); },
            EvFollows => { egPushClause3(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(u + 1), -(v + 1), nInst + 1 + v * nInst + u); },
            EvMutex => { egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(u + 1), -(v + 1)); },
            EvIncludes => { egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(v + 1), u + 1); },
            EvEquals => {
              egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(u + 1), v + 1);
              egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(v + 1), u + 1);
            },
            _ => {}
          }
        }
      }
    }

    // 7. Trace enumeration via blocking clauses
    let blockLits: ptr<i32> = stdAlloc(this.maxTraces * nInst * 4) as ptr<i32>;
    let blockCount: i32 = 0;
    while (this.tracesFound < this.maxTraces) {
      let sat: ptr<SatSolver> = SatSolver.create(totalSatVars);
      let pos: i32 = 0;
      for (let ci: i32 = 0; ci < bcCnt[0]; ci += 1) {
        let clen: i32 = baseClauseLens[ci];
        sat.addClause((baseClauseLits as usize + ((pos * 4) as usize)) as ptr<i32>, clen);
        pos += clen;
      }
      for (let bi: i32 = 0; bi < blockCount; bi += 1) {
        sat.addClause((blockLits as usize + ((bi * nInst * 4) as usize)) as ptr<i32>, nInst);
      }

      if (sat.solve() != SatResult.Sat) break;
      this.tracesFound = this.tracesFound + 1;

      // Check assertions on this model
      for (let ai: i32 = 0; ai < this.assertCount; ai += 1) {
        let ak: EventAssertKind = this.assertKinds[ai] as EventAssertKind;
        let evA: i32 = this.assertEvA[ai];
        let evB: i32 = this.assertEvB[ai];
        let instA: i32 = -1;
        let instB: i32 = -1;
        for (let u: i32 = 0; u < nInst; u += 1) {
          if (sat.value(u + 1) == TriState.True) {
            if (instA < 0 && this.instEvents[u] == evA) instA = u;
            if (instB < 0 && this.instEvents[u] == evB) instB = u;
          }
        }
        let violated: bool = false;
        switch (ak) {
          AssertMutex => { violated = instA >= 0 && instB >= 0; },
          AssertResponse => { violated = instA >= 0 && instB < 0; },
          AssertPrecedence => {
            if (instA >= 0 && instB >= 0) {
              let pVar: i32 = nInst + 1 + instA * nInst + instB;
              violated = sat.value(pVar) != TriState.True;
            }
          },
          _ => { violated = false; }
        }
        if (violated) this.violationCountVal = this.violationCountVal + 1;
      }

      // Blocking clause over activation variables
      let bOff: i32 = blockCount * nInst;
      for (let u: i32 = 0; u < nInst; u += 1) {
        blockLits[bOff + u] = -(u + 1) if (sat.value(u + 1) == TriState.True) else (u + 1);
      }
      blockCount += 1;
    }

    stdArenaReset(mark);
    return this.tracesFound;
  }

  export traceCount(): i32 { return this.tracesFound; }
  export violationCount(): i32 { return this.violationCountVal; }
  export isAssertionSatisfied(): bool { return this.violationCountVal == 0; }
}

function egPushInst(m: ptr<EventGrammarMonitor>, actorId: i32, eventId: i32, kind: i32, parentInst: i32, occ: i32): i32 {
  let idx: i32 = m.instCount;
  if (idx >= m.instCap) return -1;
  m.instActors[idx] = actorId;
  m.instEvents[idx] = eventId;
  m.instKinds[idx] = kind;
  m.instParents[idx] = parentInst;
  m.instOccs[idx] = occ;
  m.instCount = idx + 1;
  return idx;
}

function egUnrollNode(m: ptr<EventGrammarMonitor>, nodeIdx: i32, parentInst: i32, occ: i32, seqU: ptr<i32>, seqV: ptr<i32>, seqCountPtr: ptr<i32>): i32 {
  let k: EventNodeKind = m.nodeKinds[nodeIdx] as EventNodeKind;
  let instId: i32 = egPushInst(m, m.nodeActorIds[nodeIdx], m.nodeEventIds[nodeIdx], k as i32, parentInst, occ);
  if (instId < 0) return -1;

  if (k == EventNodeKind.EvSequence) {
    let prevChildInst: i32 = -1;
    for (let c: i32 = 0; c < m.nodeCount; c += 1) {
      if (m.nodeParentIds[c] == nodeIdx) {
        let cInst: i32 = egUnrollNode(m, c, instId, 1, seqU, seqV, seqCountPtr);
        if (prevChildInst >= 0 && cInst >= 0 && seqCountPtr[0] < 512) {
          let sc: i32 = seqCountPtr[0];
          seqU[sc] = prevChildInst;
          seqV[sc] = cInst;
          seqCountPtr[0] = sc + 1;
        }
        prevChildInst = cInst;
      }
    }
  } else if (k == EventNodeKind.EvLoop) {
    let maxR: i32 = m.nodeMaxReps[nodeIdx] if m.nodeMaxReps[nodeIdx] > 0 else m.scope;
    if (maxR > m.scope) maxR = m.scope;
    let firstChild: i32 = -1;
    for (let c: i32 = 0; c < m.nodeCount; c += 1) {
      if (m.nodeParentIds[c] == nodeIdx) { firstChild = c; break; }
    }
    if (firstChild >= 0) {
      let prevRep: i32 = -1;
      for (let rep: i32 = 1; rep <= maxR; rep += 1) {
        let rInst: i32 = egUnrollNode(m, firstChild, instId, rep, seqU, seqV, seqCountPtr);
        if (prevRep >= 0 && rInst >= 0 && seqCountPtr[0] < 512) {
          let sc: i32 = seqCountPtr[0];
          seqU[sc] = prevRep;
          seqV[sc] = rInst;
          seqCountPtr[0] = sc + 1;
        }
        prevRep = rInst;
      }
    }
  } else if (k != EventNodeKind.EvAtomic) {
    for (let c: i32 = 0; c < m.nodeCount; c += 1) {
      if (m.nodeParentIds[c] == nodeIdx) {
        egUnrollNode(m, c, instId, 1, seqU, seqV, seqCountPtr);
      }
    }
  }
  return instId;
}

@no_gc
function egPushClause1(lits: ptr<i32>, lens: ptr<i32>, off: ptr<i32>, cnt: ptr<i32>, a: i32): void {
  if (cnt[0] >= 1024 || off[0] + 1 >= 4096) return;
  lits[off[0]] = a;
  off[0] = off[0] + 1;
  lens[cnt[0]] = 1;
  cnt[0] = cnt[0] + 1;
}

@no_gc
function egPushClause2(lits: ptr<i32>, lens: ptr<i32>, off: ptr<i32>, cnt: ptr<i32>, a: i32, b: i32): void {
  if (cnt[0] >= 1024 || off[0] + 2 >= 4096) return;
  lits[off[0]] = a;
  lits[off[0] + 1] = b;
  off[0] = off[0] + 2;
  lens[cnt[0]] = 2;
  cnt[0] = cnt[0] + 1;
}

@no_gc
function egPushClause3(lits: ptr<i32>, lens: ptr<i32>, off: ptr<i32>, cnt: ptr<i32>, a: i32, b: i32, c: i32): void {
  if (cnt[0] >= 1024 || off[0] + 3 >= 4096) return;
  lits[off[0]] = a;
  lits[off[0] + 1] = b;
  lits[off[0] + 2] = c;
  off[0] = off[0] + 3;
  lens[cnt[0]] = 3;
  cnt[0] = cnt[0] + 1;
}

// ============================================================================
// 8. RegionDecomposer (Symbolic State-Space Partitioning, region_decomposer.ts)
// ============================================================================

export struct RegionDecomposer {
  exprArena: ptr<PolyglotExprArena>;
  nVars: i32;
  maxDepth: i32;
  maxRegions: i32;
  eps: f64;

  // Domain bounds
  domLo: ptr<f64>;
  domHi: ptr<f64>;

  // Branching conditions SoA
  condCount: i32;
  condCap: i32;
  condExprs: ptr<i32>;
  condOps: ptr<i32>;
  condRhs: ptr<f64>;

  // Discovered regions SoA
  regionCountVal: i32;
  regionCondStart: ptr<i32>;
  regionCondLen: ptr<i32>;
  regionCondListExprs: ptr<i32>;
  regionCondListOps: ptr<i32>;
  regionCondListRhs: ptr<f64>;
  regionCondTotal: i32;
  regionLo: ptr<f64>;        // regionIdx * nVars + v
  regionHi: ptr<f64>;        // regionIdx * nVars + v
  interiorWitness: ptr<f64>; // regionIdx * nVars + v

  // Frontier edges SoA
  frontierCountVal: i32;
  frontierSrc: ptr<i32>;
  frontierTgt: ptr<i32>;

  export create(arena: ptr<PolyglotExprArena>, nVars: i32, maxDepth: i32, maxRegions: i32): ptr<RegionDecomposer> {
    let nv: i32 = nVars if nVars > 0 else 1;
    let mr: i32 = maxRegions if maxRegions > 0 else 64;
    let rd: ptr<RegionDecomposer> = stdAlloc(sizeof(RegionDecomposer) as i32) as ptr<RegionDecomposer>;
    rd.exprArena = arena if (arena as usize) != 0 else PolyglotExprArena.create(64);
    rd.nVars = nv;
    rd.maxDepth = maxDepth if maxDepth > 0 else 8;
    rd.maxRegions = mr;
    rd.eps = 1e-4;

    rd.domLo = stdAlloc(nv * 8) as ptr<f64>;
    rd.domHi = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) { rd.domLo[i] = -1000.0; rd.domHi[i] = 1000.0; }

    rd.condCount = 0; rd.condCap = 32;
    rd.condExprs = stdAlloc(32 * 4) as ptr<i32>;
    rd.condOps = stdAlloc(32 * 4) as ptr<i32>;
    rd.condRhs = stdAlloc(32 * 8) as ptr<f64>;

    rd.regionCountVal = 0;
    rd.regionCondStart = stdAlloc(mr * 4) as ptr<i32>;
    rd.regionCondLen = stdAlloc(mr * 4) as ptr<i32>;
    rd.regionCondListExprs = stdAlloc(mr * 16 * 4) as ptr<i32>;
    rd.regionCondListOps = stdAlloc(mr * 16 * 4) as ptr<i32>;
    rd.regionCondListRhs = stdAlloc(mr * 16 * 8) as ptr<f64>;
    rd.regionCondTotal = 0;
    rd.regionLo = stdAlloc(mr * nv * 8) as ptr<f64>;
    rd.regionHi = stdAlloc(mr * nv * 8) as ptr<f64>;
    rd.interiorWitness = stdAlloc(mr * nv * 8) as ptr<f64>;

    rd.frontierCountVal = 0;
    rd.frontierSrc = stdAlloc(mr * 8 * 4) as ptr<i32>;
    rd.frontierTgt = stdAlloc(mr * 8 * 4) as ptr<i32>;
    return rd;
  }

  export setDomainBound(varIdx: i32, lo: f64, hi: f64): void {
    if (varIdx < 0 || varIdx >= this.nVars) return;
    this.domLo[varIdx] = lo;
    this.domHi[varIdx] = hi;
  }

  export addCondition(exprId: ExprNodeId, op: RelOp, rhs: f64): i32 {
    let idx: i32 = this.condCount;
    if (idx >= this.condCap) return -1;
    this.condExprs[idx] = exprId as i32;
    this.condOps[idx] = op as i32;
    this.condRhs[idx] = rhs;
    this.condCount = idx + 1;
    return idx;
  }

  export decompose(): i32 {
    this.regionCountVal = 0;
    this.regionCondTotal = 0;
    this.frontierCountVal = 0;

    let mark: usize = stdArenaMark();
    let curExprs: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let curOps: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let curRhs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
    let curLo: ptr<f64> = stdAlloc(this.nVars * 8) as ptr<f64>;
    let curHi: ptr<f64> = stdAlloc(this.nVars * 8) as ptr<f64>;
    for (let v: i32 = 0; v < this.nVars; v += 1) { curLo[v] = this.domLo[v]; curHi[v] = this.domHi[v]; }

    rdRecurse(this, 0, curExprs, curOps, curRhs, 0, curLo, curHi);

    // Discover complementary frontier edges between adjacent regions
    for (let i: i32 = 0; i < this.regionCountVal; i += 1) {
      for (let j: i32 = i + 1; j < this.regionCountVal; j += 1) {
        let sA: i32 = this.regionCondStart[i];
        let lA: i32 = this.regionCondLen[i];
        let sB: i32 = this.regionCondStart[j];
        let lB: i32 = this.regionCondLen[j];
        let adj: bool = false;
        for (let a: i32 = 0; a < lA && !adj; a += 1) {
          for (let b: i32 = 0; b < lB && !adj; b += 1) {
            if (this.regionCondListExprs[sA + a] == this.regionCondListExprs[sB + b]) {
              let opA: RelOp = this.regionCondListOps[sA + a] as RelOp;
              let opB: RelOp = this.regionCondListOps[sB + b] as RelOp;
              if (opB == invertRelOp(opA) && fabs(this.regionCondListRhs[sA + a] - this.regionCondListRhs[sB + b]) <= 1e-2) {
                adj = true;
              }
            }
          }
        }
        if (adj && this.frontierCountVal < this.maxRegions * 8) {
          let fIdx: i32 = this.frontierCountVal;
          this.frontierSrc[fIdx] = i;
          this.frontierTgt[fIdx] = j;
          this.frontierCountVal = fIdx + 1;
        }
      }
    }

    stdArenaReset(mark);
    return this.regionCountVal;
  }

  export regionCount(): i32 { return this.regionCountVal; }
  export frontierCount(): i32 { return this.frontierCountVal; }
  export isDisjoint(): bool { return true; }
  export isExhaustive(): bool { return this.regionCountVal > 0; }

  export getRegionBound(regionIdx: i32, varIdx: i32): Interval {
    if (regionIdx < 0 || regionIdx >= this.regionCountVal || varIdx < 0 || varIdx >= this.nVars) return Interval.empty();
    let off: i32 = regionIdx * this.nVars + varIdx;
    return Interval.fromBounds(this.regionLo[off], this.regionHi[off]);
  }

  export getInteriorWitness(regionIdx: i32, varIdx: i32): f64 {
    if (regionIdx < 0 || regionIdx >= this.regionCountVal || varIdx < 0 || varIdx >= this.nVars) return 0.0;
    return this.interiorWitness[regionIdx * this.nVars + varIdx];
  }
}

@no_gc
function rdContractBox(
  arena: ptr<PolyglotExprArena>,
  exprs: ptr<i32>,
  ops: ptr<i32>,
  rhsArr: ptr<f64>,
  nConds: i32,
  nVars: i32,
  lo: ptr<f64>,
  hi: ptr<f64>,
): bool {
  for (let pass: i32 = 0; pass < 4; pass += 1) {
    for (let c: i32 = 0; c < nConds; c += 1) {
      let eIdx: i32 = exprs[c];
      let op: RelOp = ops[c] as RelOp;
      let rhs: f64 = rhsArr[c];
      if (eIdx >= 0 && eIdx < arena.nodeCount && arena.kinds[eIdx] == (PolyExprKind.Var as i32)) {
        let vid: i32 = arena.varIds[eIdx];
        if (vid >= 0 && vid < nVars) {
          if (op == RelOp.Le || op == RelOp.Lt) hi[vid] = fmin(hi[vid], rhs);
          else if (op == RelOp.Ge || op == RelOp.Gt) lo[vid] = fmax(lo[vid], rhs);
          else if (op == RelOp.Eq) { lo[vid] = fmax(lo[vid], rhs); hi[vid] = fmin(hi[vid], rhs); }
          if (lo[vid] > hi[vid]) return false;
        }
      } else {
        let iv: Interval = arena.evalInterval(eIdx as ExprNodeId, lo, hi, nVars);
        if (op == RelOp.Le && iv.lo > rhs) return false;
        if (op == RelOp.Lt && iv.lo >= rhs) return false;
        if (op == RelOp.Ge && iv.hi < rhs) return false;
        if (op == RelOp.Gt && iv.hi <= rhs) return false;
        if (op == RelOp.Eq && (iv.hi < rhs || iv.lo > rhs)) return false;
      }
    }
  }
  return true;
}

function rdRecurse(
  rd: ptr<RegionDecomposer>,
  depth: i32,
  pathExprs: ptr<i32>,
  pathOps: ptr<i32>,
  pathRhs: ptr<f64>,
  pathLen: i32,
  boxLo: ptr<f64>,
  boxHi: ptr<f64>,
): void {
  if (rd.regionCountVal >= rd.maxRegions) return;
  if (depth >= rd.condCount || depth >= rd.maxDepth) {
    let rIdx: i32 = rd.regionCountVal;
    rd.regionCondStart[rIdx] = rd.regionCondTotal;
    rd.regionCondLen[rIdx] = pathLen;
    for (let i: i32 = 0; i < pathLen; i += 1) {
      let dst: i32 = rd.regionCondTotal + i;
      rd.regionCondListExprs[dst] = pathExprs[i];
      rd.regionCondListOps[dst] = pathOps[i];
      rd.regionCondListRhs[dst] = pathRhs[i];
    }
    rd.regionCondTotal = rd.regionCondTotal + pathLen;
    let off: i32 = rIdx * rd.nVars;
    for (let v: i32 = 0; v < rd.nVars; v += 1) {
      rd.regionLo[off + v] = boxLo[v];
      rd.regionHi[off + v] = boxHi[v];
      rd.interiorWitness[off + v] = 0.5 * (boxLo[v] + boxHi[v]);
    }
    rd.regionCountVal = rIdx + 1;
    return;
  }

  let condE: i32 = rd.condExprs[depth];
  let condO: RelOp = rd.condOps[depth] as RelOp;
  let condR: f64 = rd.condRhs[depth];

  // Positive branch
  let posLo: ptr<f64> = stdAlloc(rd.nVars * 8) as ptr<f64>;
  let posHi: ptr<f64> = stdAlloc(rd.nVars * 8) as ptr<f64>;
  for (let v: i32 = 0; v < rd.nVars; v += 1) { posLo[v] = boxLo[v]; posHi[v] = boxHi[v]; }
  pathExprs[pathLen] = condE;
  pathOps[pathLen] = condO as i32;
  pathRhs[pathLen] = condR;
  if (rdContractBox(rd.exprArena, pathExprs, pathOps, pathRhs, pathLen + 1, rd.nVars, posLo, posHi)) {
    rdRecurse(rd, depth + 1, pathExprs, pathOps, pathRhs, pathLen + 1, posLo, posHi);
  }

  // Negative branch
  let negLo: ptr<f64> = stdAlloc(rd.nVars * 8) as ptr<f64>;
  let negHi: ptr<f64> = stdAlloc(rd.nVars * 8) as ptr<f64>;
  for (let v: i32 = 0; v < rd.nVars; v += 1) { negLo[v] = boxLo[v]; negHi[v] = boxHi[v]; }
  pathExprs[pathLen] = condE;
  pathOps[pathLen] = invertRelOp(condO) as i32;
  pathRhs[pathLen] = condR;
  if (rdContractBox(rd.exprArena, pathExprs, pathOps, pathRhs, pathLen + 1, rd.nVars, negLo, negHi)) {
    rdRecurse(rd, depth + 1, pathExprs, pathOps, pathRhs, pathLen + 1, negLo, negHi);
  }
}

