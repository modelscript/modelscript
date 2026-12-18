// SPDX-License-Identifier: AGPL-3.0-or-later
// Delete-and-Rederive (DRed) Incremental Ontology & Datalog Maintenance Engine.
// Ported from packages/ontology/src/dred_engine.ts using SoA linear-memory layouts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";

export newtype FactId = i32;
export newtype EdgeId = i32;

export enum TripleState {
  Absent = 0,
  Asserted = 1,
  Derived = 2,
  OverDeleted = 3,
  Rederived = 4,
}

export struct DredRule {
  headPred: i32;
  b1Pred: i32;
  b2Pred: i32;
  join1Slot1: i32;
  join1Slot2: i32;
  h1Src: i32;
  h2Src: i32;
  h3Src: i32;
}

@no_gc
function hashTriple(s: i32, p: i32, o: i32): i32 {
  let h: i32 = (s * 73856093) ^ (p * 19349663) ^ (o * 83492791);
  return h & 0x7fffffff;
}

@no_gc
function nextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) {
    p = p * 2;
  }
  return p;
}

@no_gc
function dredContainsI32(arr: ptr<i32>, cnt: i32, val: i32): bool {
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (arr[i] == val) return true;
  }
  return false;
}

export struct DredEngine {
  scratch: ptr<ScratchPool>;

  // SoA fact arrays
  factCount: i32;
  factCap: i32;
  factS: ptr<i32>;
  factP: ptr<i32>;
  factO: ptr<i32>;
  factState: ptr<i32>;
  assertCount: ptr<i32>;
  deriveCount: ptr<i32>;
  supHeadOcc: ptr<i32>;

  // Open-addressing hash table: 0 = empty, >0 = factId + 1
  hashBuckets: ptr<i32>;
  hashCap: i32;

  // SoA derivation hyperedges
  edgeCount: i32;
  edgeCap: i32;
  edgeDerivedFact: ptr<i32>;
  edgeSupOffset: ptr<i32>;
  edgeSupLen: ptr<i32>;
  edgeActive: ptr<u8>;

  // Flat support fact ID pool for hyperedges
  supPool: ptr<i32>;
  supPoolLen: i32;
  supPoolCap: i32;

  // Forward occurrence list: support FactId -> EdgeId
  occEdgeId: ptr<i32>;
  occNext: ptr<i32>;
  occCount: i32;
  occCap: i32;

  // Optional Datalog rules for rule-driven rederivation in recompute()
  rulesPtr: ptr<DredRule>;
  ruleCount: i32;
  ruleCap: i32;

  // Pending over-deleted and cycle-check candidate queues
  overDeletedQueue: ptr<i32>;
  overDeletedCount: i32;
  overDeletedCap: i32;
  candidateQueue: ptr<i32>;
  candidateCount: i32;
  candidateCap: i32;

  create(initFacts: i32, initEdges: i32): ptr<DredEngine> {
    let fc: i32 = initFacts if initFacts > 32 else 256;
    let ec: i32 = initEdges if initEdges > 32 else 256;
    let hc: i32 = nextPow2(fc * 2);

    let d: ptr<DredEngine> = stdAlloc(sizeof(DredEngine) as i32) as ptr<DredEngine>;
    d.scratch = scratchPoolNew(8192);

    d.factCount = 0;
    d.factCap = fc;
    d.factS = stdAlloc(fc * 4) as ptr<i32>;
    d.factP = stdAlloc(fc * 4) as ptr<i32>;
    d.factO = stdAlloc(fc * 4) as ptr<i32>;
    d.factState = stdAlloc(fc * 4) as ptr<i32>;
    d.assertCount = stdAlloc(fc * 4) as ptr<i32>;
    d.deriveCount = stdAlloc(fc * 4) as ptr<i32>;
    d.supHeadOcc = stdAlloc(fc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < fc; i += 1) d.supHeadOcc[i] = -1;

    d.hashCap = hc;
    d.hashBuckets = stdAlloc(hc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < hc; i += 1) d.hashBuckets[i] = 0;

    d.edgeCount = 0;
    d.edgeCap = ec;
    d.edgeDerivedFact = stdAlloc(ec * 4) as ptr<i32>;
    d.edgeSupOffset = stdAlloc(ec * 4) as ptr<i32>;
    d.edgeSupLen = stdAlloc(ec * 4) as ptr<i32>;
    d.edgeActive = stdAlloc(ec) as ptr<u8>;

    d.supPoolCap = ec * 4;
    d.supPoolLen = 0;
    d.supPool = stdAlloc(d.supPoolCap * 4) as ptr<i32>;

    d.occCap = ec * 4;
    d.occCount = 0;
    d.occEdgeId = stdAlloc(d.occCap * 4) as ptr<i32>;
    d.occNext = stdAlloc(d.occCap * 4) as ptr<i32>;

    d.ruleCap = 64;
    d.ruleCount = 0;
    d.rulesPtr = stdAlloc(d.ruleCap * (sizeof(DredRule) as i32)) as ptr<DredRule>;

    d.overDeletedCap = 256;
    d.overDeletedCount = 0;
    d.overDeletedQueue = stdAlloc(d.overDeletedCap * 4) as ptr<i32>;

    d.candidateCap = 256;
    d.candidateCount = 0;
    d.candidateQueue = stdAlloc(d.candidateCap * 4) as ptr<i32>;

    return d;
  }

  rehashFacts(newCap: i32): void {
    let nb: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < newCap; i += 1) nb[i] = 0;
    let mask: i32 = newCap - 1;
    for (let fid: i32 = 0; fid < this.factCount; fid += 1) {
      let slot: i32 = hashTriple(this.factS[fid], this.factP[fid], this.factO[fid]) & mask;
      while (nb[slot] != 0) slot = (slot + 1) & mask;
      nb[slot] = fid + 1;
    }
    this.hashBuckets = nb;
    this.hashCap = newCap;
  }

  ensureFactCap(): void {
    if (this.factCount < this.factCap) return;
    let nc: i32 = this.factCap * 2;
    let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nHo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.factCount; i += 1) {
      nS[i] = this.factS[i];
      nP[i] = this.factP[i];
      nO[i] = this.factO[i];
      nSt[i] = this.factState[i];
      nAc[i] = this.assertCount[i];
      nDc[i] = this.deriveCount[i];
      nHo[i] = this.supHeadOcc[i];
    }
    for (let i: i32 = this.factCount; i < nc; i += 1) nHo[i] = -1;
    this.factS = nS;
    this.factP = nP;
    this.factO = nO;
    this.factState = nSt;
    this.assertCount = nAc;
    this.deriveCount = nDc;
    this.supHeadOcc = nHo;
    this.factCap = nc;
    if ((this.factCount + 1) * 10 >= this.hashCap * 7) {
      this.rehashFacts(this.hashCap * 2);
    }
  }

  findFact(s: i32, p: i32, o: i32): FactId {
    let mask: i32 = this.hashCap - 1;
    let slot: i32 = hashTriple(s, p, o) & mask;
    let guard: i32 = 0;
    while (guard < this.hashCap) {
      let entry: i32 = this.hashBuckets[slot];
      if (entry == 0) return (-1) as FactId;
      let fid: i32 = entry - 1;
      if (this.factS[fid] == s && this.factP[fid] == p && this.factO[fid] == o) {
        return fid as FactId;
      }
      slot = (slot + 1) & mask;
      guard += 1;
    }
    return (-1) as FactId;
  }

  getOrCreateFact(s: i32, p: i32, o: i32): FactId {
    let existing: FactId = this.findFact(s, p, o);
    if ((existing as i32) >= 0) return existing;
    this.ensureFactCap();
    if ((this.factCount + 1) * 10 >= this.hashCap * 7) {
      this.rehashFacts(this.hashCap * 2);
    }
    let fid: i32 = this.factCount;
    this.factCount = fid + 1;
    this.factS[fid] = s;
    this.factP[fid] = p;
    this.factO[fid] = o;
    this.factState[fid] = TripleState.Absent as i32;
    this.assertCount[fid] = 0;
    this.deriveCount[fid] = 0;
    this.supHeadOcc[fid] = -1;

    let mask: i32 = this.hashCap - 1;
    let slot: i32 = hashTriple(s, p, o) & mask;
    while (this.hashBuckets[slot] != 0) slot = (slot + 1) & mask;
    this.hashBuckets[slot] = fid + 1;
    return fid as FactId;
  }

  pushOverDeleted(fid: i32): void {
    if (this.overDeletedCount >= this.overDeletedCap) {
      let nc: i32 = this.overDeletedCap * 2;
      let nq: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.overDeletedCount; i += 1) nq[i] = this.overDeletedQueue[i];
      this.overDeletedQueue = nq;
      this.overDeletedCap = nc;
    }
    this.overDeletedQueue[this.overDeletedCount] = fid;
    this.overDeletedCount += 1;
  }

  pushCandidate(fid: i32): void {
    if (this.candidateCount >= this.candidateCap) {
      let nc: i32 = this.candidateCap * 2;
      let nq: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.candidateCount; i += 1) nq[i] = this.candidateQueue[i];
      this.candidateQueue = nq;
      this.candidateCap = nc;
    }
    this.candidateQueue[this.candidateCount] = fid;
    this.candidateCount += 1;
  }

  insertFact(s: i32, p: i32, o: i32): bool {
    let fid: i32 = this.getOrCreateFact(s, p, o) as i32;
    let prevTotal: i32 = this.assertCount[fid] + this.deriveCount[fid];
    this.assertCount[fid] = this.assertCount[fid] + 1;
    this.factState[fid] = TripleState.Asserted as i32;
    return prevTotal == 0;
  }

  hasActiveEdge(headFact: i32, supSorted: ptr<i32>, supLen: i32): i32 {
    if (supLen <= 0) return -1;
    let firstSup: i32 = supSorted[0];
    let occ: i32 = this.supHeadOcc[firstSup];
    while (occ >= 0) {
      let eid: i32 = this.occEdgeId[occ];
      if (this.edgeActive[eid] != (0u8) && this.edgeDerivedFact[eid] == headFact && this.edgeSupLen[eid] == supLen) {
        let off: i32 = this.edgeSupOffset[eid];
        let same: bool = true;
        for (let k: i32 = 0; k < supLen; k += 1) {
          if (this.supPool[off + k] != supSorted[k]) {
            same = false;
            break;
          }
        }
        if (same) return eid;
      }
      occ = this.occNext[occ];
    }
    return -1;
  }

  addOccurrence(supFid: i32, eid: i32): void {
    if (this.occCount >= this.occCap) {
      let nc: i32 = this.occCap * 2;
      let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < this.occCount; i += 1) {
        ne[i] = this.occEdgeId[i];
        nn[i] = this.occNext[i];
      }
      this.occEdgeId = ne;
      this.occNext = nn;
      this.occCap = nc;
    }
    let idx: i32 = this.occCount;
    this.occCount = idx + 1;
    this.occEdgeId[idx] = eid;
    this.occNext[idx] = this.supHeadOcc[supFid];
    this.supHeadOcc[supFid] = idx;
  }

  recordDerivation(headFact: FactId, supFacts: ptr<i32>, supCount: i32): bool {
    let hFid: i32 = headFact as i32;
    if (hFid < 0 || hFid >= this.factCount || supCount <= 0 || (supFacts as usize) == 0) return false;

    let okEdge: bool = true;
    let sc: ScratchScope = scratchScope(this.scratch);
    with (sc) {
      let sorted: ptr<i32> = sc.allocI32(supCount);
      let sortedLen: i32 = 0;
      for (let i: i32 = 0; i < supCount; i += 1) {
        let sf: i32 = supFacts[i];
        if (sf == hFid || sf < 0 || sf >= this.factCount) {
          okEdge = false;
          break;
        }
        if (!dredContainsI32(sorted, sortedLen, sf)) {
          sorted[sortedLen] = sf;
          sortedLen += 1;
        }
      }
      if (okEdge && sortedLen == 0) okEdge = false;
      if (okEdge) {
        // Insertion sort canonicalizes support order for hyperedge deduplication
        for (let i: i32 = 1; i < sortedLen; i += 1) {
          let key: i32 = sorted[i];
          let j: i32 = i - 1;
          while (j >= 0 && sorted[j] > key) {
            sorted[j + 1] = sorted[j];
            j -= 1;
          }
          sorted[j + 1] = key;
        }
        if (this.hasActiveEdge(hFid, sorted, sortedLen) >= 0) {
          okEdge = false;
        }
      }
      if (okEdge) {
        if (this.edgeCount >= this.edgeCap) {
          let nc: i32 = this.edgeCap * 2;
          let nDf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          let nSo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          let nSl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          let nAc: ptr<u8> = stdAlloc(nc) as ptr<u8>;
          for (let i: i32 = 0; i < this.edgeCount; i += 1) {
            nDf[i] = this.edgeDerivedFact[i];
            nSo[i] = this.edgeSupOffset[i];
            nSl[i] = this.edgeSupLen[i];
            nAc[i] = this.edgeActive[i];
          }
          this.edgeDerivedFact = nDf;
          this.edgeSupOffset = nSo;
          this.edgeSupLen = nSl;
          this.edgeActive = nAc;
          this.edgeCap = nc;
        }

        if (this.supPoolLen + sortedLen > this.supPoolCap) {
          let nc: i32 = (this.supPoolCap + sortedLen) * 2;
          let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          for (let i: i32 = 0; i < this.supPoolLen; i += 1) np[i] = this.supPool[i];
          this.supPool = np;
          this.supPoolCap = nc;
        }

        let eid: i32 = this.edgeCount;
        this.edgeCount = eid + 1;
        let off: i32 = this.supPoolLen;
        this.supPoolLen = off + sortedLen;
        for (let i: i32 = 0; i < sortedLen; i += 1) {
          this.supPool[off + i] = sorted[i];
          this.addOccurrence(sorted[i], eid);
        }
        this.edgeDerivedFact[eid] = hFid;
        this.edgeSupOffset[eid] = off;
        this.edgeSupLen[eid] = sortedLen;
        this.edgeActive[eid] = 1u8;
      }
    }
    if (!okEdge) return false;

    let prevTotal: i32 = this.assertCount[hFid] + this.deriveCount[hFid];
    this.deriveCount[hFid] = this.deriveCount[hFid] + 1;
    if (this.assertCount[hFid] == 0) {
      let curSt: TripleState = this.factState[hFid] as TripleState;
      switch (curSt) {
        OverDeleted => { this.factState[hFid] = TripleState.Rederived as i32; },
        Absent => { this.factState[hFid] = TripleState.Derived as i32; },
        _ => {},
      }
    }
    return prevTotal == 0;
  }

  recordDerivationTriple(s: i32, p: i32, o: i32, supFacts: ptr<i32>, supCount: i32): bool {
    let headFid: FactId = this.getOrCreateFact(s, p, o);
    return this.recordDerivation(headFid, supFacts, supCount);
  }

  addRule(
    headPred: i32,
    b1Pred: i32,
    b2Pred: i32,
    j1: i32,
    j2: i32,
    h1: i32,
    h2: i32,
    h3: i32
  ): i32 {
    if (this.ruleCount >= this.ruleCap) {
      let nc: i32 = this.ruleCap * 2;
      let nr: ptr<DredRule> = stdAlloc(nc * (sizeof(DredRule) as i32)) as ptr<DredRule>;
      for (let i: i32 = 0; i < this.ruleCount; i += 1) nr[i] = this.rulesPtr[i];
      this.rulesPtr = nr;
      this.ruleCap = nc;
    }
    let idx: i32 = this.ruleCount;
    this.ruleCount = idx + 1;
    this.rulesPtr[idx] = DredRule {
      headPred: headPred,
      b1Pred: b1Pred,
      b2Pred: b2Pred,
      join1Slot1: j1,
      join1Slot2: j2,
      h1Src: h1,
      h2Src: h2,
      h3Src: h3,
    };
    return idx;
  }

  deactivateEdge(eid: i32): i32 {
    if (this.edgeActive[eid] == (0u8)) return -1;
    this.edgeActive[eid] = 0u8;
    let derivedFid: i32 = this.edgeDerivedFact[eid];
    if (this.deriveCount[derivedFid] > 0) {
      this.deriveCount[derivedFid] = this.deriveCount[derivedFid] - 1;
    }
    return derivedFid;
  }

  // Delete an assertion and over-delete dependent derivations via O(delta) hyperedge BFS.
  deleteFact(s: i32, p: i32, o: i32): i32 {
    let fid: i32 = this.findFact(s, p, o) as i32;
    if (fid < 0 || this.assertCount[fid] <= 0) return 0;

    this.assertCount[fid] = this.assertCount[fid] - 1;
    let totalAfter: i32 = this.assertCount[fid] + this.deriveCount[fid];
    if (totalAfter > 0) {
      if (this.assertCount[fid] == 0) {
        this.factState[fid] = TripleState.Derived as i32;
        this.pushCandidate(fid);
      }
      return 0;
    }

    let overDeletedNow: i32 = 0;
    let sc: ScratchScope = scratchScope(this.scratch);
    with (sc) {
      let bfsQueue: ptr<i32> = sc.allocI32(this.factCount + 16);
      let qHead: i32 = 0;
      let qTail: i32 = 0;
      this.factState[fid] = TripleState.OverDeleted as i32;
      this.pushOverDeleted(fid);
      bfsQueue[qTail] = fid;
      qTail += 1;
      overDeletedNow += 1;

      while (qHead < qTail) {
        let deadFid: i32 = bfsQueue[qHead];
        qHead += 1;
        let occ: i32 = this.supHeadOcc[deadFid];
        while (occ >= 0) {
          let eid: i32 = this.occEdgeId[occ];
          if (this.edgeActive[eid] != (0u8)) {
            let derivedFid: i32 = this.deactivateEdge(eid);
            if (derivedFid >= 0) {
              let tot: i32 = this.assertCount[derivedFid] + this.deriveCount[derivedFid];
              if (tot == 0 && this.factState[derivedFid] != (TripleState.OverDeleted as i32)) {
                this.factState[derivedFid] = TripleState.OverDeleted as i32;
                this.pushOverDeleted(derivedFid);
                bfsQueue[qTail] = derivedFid;
                qTail += 1;
                overDeletedNow += 1;
              } else if (this.assertCount[derivedFid] == 0 && this.deriveCount[derivedFid] > 0) {
                this.pushCandidate(derivedFid);
              }
            }
          }
          occ = this.occNext[occ];
        }
      }
    }
    return overDeletedNow;
  }

  factArg(fid: i32, slot: i32): i32 {
    if (slot == 1) return this.factS[fid];
    if (slot == 2) return this.factP[fid];
    if (slot == 3) return this.factO[fid];
    return 0;
  }

  pickHeadArg(src: i32, f1: i32, f2: i32): i32 {
    if (src == 0) return 0;
    if (src >= 1 && src <= 3) return this.factArg(f1, src);
    if (src >= 4 && src <= 6 && f2 >= 0) return this.factArg(f2, src - 3);
    return 0;
  }

  isLiveState(st: i32): bool {
    return st == (TripleState.Asserted as i32) || st == (TripleState.Derived as i32) || st == (TripleState.Rederived as i32);
  }

  fireRulesPass(): i32 {
    if (this.ruleCount <= 0) return 0;
    let totalNew: i32 = 0;
    let sup2: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let iter: i32 = 0;
    while (iter < 64) {
      let roundNew: i32 = 0;
      let curFacts: i32 = this.factCount;
      for (let ri: i32 = 0; ri < this.ruleCount; ri += 1) {
        let r: DredRule = this.rulesPtr[ri];
        for (let i: i32 = 0; i < curFacts; i += 1) {
          if (this.factP[i] != r.b1Pred || !DredEngine.isLiveState(this.factState[i])) continue;
          if (r.b2Pred < 0) {
            let hs: i32 = this.pickHeadArg(r.h1Src, i, -1);
            let ho: i32 = this.pickHeadArg(r.h3Src, i, -1);
            sup2[0] = i;
            if (this.recordDerivationTriple(hs, r.headPred, ho, sup2, 1)) {
              roundNew += 1;
            }
          } else {
            for (let j: i32 = 0; j < curFacts; j += 1) {
              if (this.factP[j] != r.b2Pred || !DredEngine.isLiveState(this.factState[j])) continue;
              let ok: bool = (r.join1Slot1 == 0) || (this.factArg(i, r.join1Slot1) == this.factArg(j, r.join1Slot2));
              if (ok) {
                let hs: i32 = this.pickHeadArg(r.h1Src, i, j);
                let ho: i32 = this.pickHeadArg(r.h3Src, i, j);
                sup2[0] = i;
                sup2[1] = j;
                if (this.recordDerivationTriple(hs, r.headPred, ho, sup2, 2)) {
                  roundNew += 1;
                }
              }
            }
          }
        }
      }
      totalNew += roundNew;
      if (roundNew == 0) break;
      iter += 1;
    }
    return totalNew;
  }

  // Recomputes grounded derivations: rederives alternative proofs, prunes ungrounded cycles,
  // and finalizes OverDeleted facts to Absent. Returns count of rederived facts.
  recompute(): i32 {
    let rederivedCount: i32 = 0;

    // 1. Fire registered rules to discover alternative derivations from surviving facts
    this.fireRulesPass();

    // 2. Grounding pass from Asserted facts across all active hyperedges (eliminates self-cycles)
    let sc: ScratchScope = scratchScope(this.scratch);
    with (sc) {
      let nFacts: i32 = this.factCount;
      let grounded: ptr<u8> = sc.allocU8(nFacts + 1);
      let gQueue: ptr<i32> = sc.allocI32(nFacts + 1);
      let gHead: i32 = 0;
      let gTail: i32 = 0;

      for (let i: i32 = 0; i < nFacts; i += 1) {
        if (this.assertCount[i] > 0) {
          grounded[i] = 1u8;
          this.factState[i] = TripleState.Asserted as i32;
          gQueue[gTail] = i;
          gTail += 1;
        } else {
          grounded[i] = 0u8;
        }
      }

      let nEdges: i32 = this.edgeCount;
      let edgeRem: ptr<i32> = sc.allocI32(nEdges + 1);
      for (let e: i32 = 0; e < nEdges; e += 1) {
        if (this.edgeActive[e] == (0u8)) {
          edgeRem[e] = -1;
          continue;
        }
        let off: i32 = this.edgeSupOffset[e];
        let slen: i32 = this.edgeSupLen[e];
        let missing: i32 = 0;
        for (let k: i32 = 0; k < slen; k += 1) {
          if (grounded[this.supPool[off + k]] == (0u8)) missing += 1;
        }
        edgeRem[e] = missing;
        if (missing == 0) {
          let headFid: i32 = this.edgeDerivedFact[e];
          if (grounded[headFid] == (0u8)) {
            grounded[headFid] = 1u8;
            gQueue[gTail] = headFid;
            gTail += 1;
          }
        }
      }

      while (gHead < gTail) {
        let gFid: i32 = gQueue[gHead];
        gHead += 1;
        let occ: i32 = this.supHeadOcc[gFid];
        while (occ >= 0) {
          let eid: i32 = this.occEdgeId[occ];
          if (edgeRem[eid] > 0) {
            edgeRem[eid] = edgeRem[eid] - 1;
            if (edgeRem[eid] == 0) {
              let headFid: i32 = this.edgeDerivedFact[eid];
              if (grounded[headFid] == (0u8)) {
                grounded[headFid] = 1u8;
                gQueue[gTail] = headFid;
                gTail += 1;
              }
            }
          }
          occ = this.occNext[occ];
        }
      }

      // Prune ALL ungrounded facts (including ungrounded self-cycles) and mark grounded OverDeleted as Rederived
      for (let i: i32 = 0; i < this.overDeletedCount; i += 1) {
        let fid: i32 = this.overDeletedQueue[i];
        if (grounded[fid] != (0u8) && this.assertCount[fid] == 0) {
          this.factState[fid] = TripleState.Rederived as i32;
        }
      }

      for (let i: i32 = 0; i < nFacts; i += 1) {
        if (grounded[i] == (0u8) && this.assertCount[i] == 0) {
          this.factState[i] = TripleState.Absent as i32;
          this.deriveCount[i] = 0;
        } else if (this.factState[i] == (TripleState.Rederived as i32)) {
          rederivedCount += 1;
        }
      }

      // Deactivate any edges whose head ended up ungrounded
      for (let e: i32 = 0; e < nEdges; e += 1) {
        if (this.edgeActive[e] != (0u8)) {
          let headFid: i32 = this.edgeDerivedFact[e];
          if (grounded[headFid] == (0u8)) {
            this.edgeActive[e] = 0u8;
          }
        }
      }
    }

    this.overDeletedCount = 0;
    this.candidateCount = 0;
    return rederivedCount;
  }

  isSupported(s: i32, p: i32, o: i32): bool {
    let fid: i32 = this.findFact(s, p, o) as i32;
    if (fid < 0) return false;
    return DredEngine.isLiveState(this.factState[fid]);
  }

  getState(s: i32, p: i32, o: i32): TripleState {
    let fid: i32 = this.findFact(s, p, o) as i32;
    if (fid < 0) return TripleState.Absent;
    return this.factState[fid] as TripleState;
  }

  getSupportCount(s: i32, p: i32, o: i32): i32 {
    let fid: i32 = this.findFact(s, p, o) as i32;
    if (fid < 0) return 0;
    return this.assertCount[fid] + this.deriveCount[fid];
  }

  liveCount(): i32 {
    let cnt: i32 = 0;
    for (let i: i32 = 0; i < this.factCount; i += 1) {
      if (DredEngine.isLiveState(this.factState[i])) cnt += 1;
    }
    return cnt;
  }

  clear(): void {
    this.factCount = 0;
    this.edgeCount = 0;
    this.supPoolLen = 0;
    this.occCount = 0;
    this.overDeletedCount = 0;
    this.candidateCount = 0;
    for (let i: i32 = 0; i < this.hashCap; i += 1) this.hashBuckets[i] = 0;
    for (let i: i32 = 0; i < this.factCap; i += 1) this.supHeadOcc[i] = -1;
  }
}
