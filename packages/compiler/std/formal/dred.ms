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

  fn create(initFacts: i32, initEdges: i32): ptr<DredEngine> {
    let fc: i32 = initFacts > 32 ? initFacts : 256;
    let ec: i32 = initEdges > 32 ? initEdges : 256;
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

  fn rehashFacts(self: ptr<DredEngine>, newCap: i32): void {
    let nb: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < newCap; i += 1) nb[i] = 0;
    let mask: i32 = newCap - 1;
    for (let fid: i32 = 0; fid < self.factCount; fid += 1) {
      let slot: i32 = hashTriple(self.factS[fid], self.factP[fid], self.factO[fid]) & mask;
      while (nb[slot] != 0) slot = (slot + 1) & mask;
      nb[slot] = fid + 1;
    }
    self.hashBuckets = nb;
    self.hashCap = newCap;
  }

  fn ensureFactCap(self: ptr<DredEngine>): void {
    if (self.factCount < self.factCap) return;
    let nc: i32 = self.factCap * 2;
    let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nDc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nHo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.factCount; i += 1) {
      nS[i] = self.factS[i];
      nP[i] = self.factP[i];
      nO[i] = self.factO[i];
      nSt[i] = self.factState[i];
      nAc[i] = self.assertCount[i];
      nDc[i] = self.deriveCount[i];
      nHo[i] = self.supHeadOcc[i];
    }
    for (let i: i32 = self.factCount; i < nc; i += 1) nHo[i] = -1;
    self.factS = nS;
    self.factP = nP;
    self.factO = nO;
    self.factState = nSt;
    self.assertCount = nAc;
    self.deriveCount = nDc;
    self.supHeadOcc = nHo;
    self.factCap = nc;
    if ((self.factCount + 1) * 10 >= self.hashCap * 7) {
      self.rehashFacts(self.hashCap * 2);
    }
  }

  fn findFact(self: ptr<DredEngine>, s: i32, p: i32, o: i32): FactId {
    let mask: i32 = self.hashCap - 1;
    let slot: i32 = hashTriple(s, p, o) & mask;
    let guard: i32 = 0;
    while (guard < self.hashCap) {
      let entry: i32 = self.hashBuckets[slot];
      if (entry == 0) return (-1) as FactId;
      let fid: i32 = entry - 1;
      if (self.factS[fid] == s && self.factP[fid] == p && self.factO[fid] == o) {
        return fid as FactId;
      }
      slot = (slot + 1) & mask;
      guard += 1;
    }
    return (-1) as FactId;
  }

  fn getOrCreateFact(self: ptr<DredEngine>, s: i32, p: i32, o: i32): FactId {
    let existing: FactId = self.findFact(s, p, o);
    if ((existing as i32) >= 0) return existing;
    self.ensureFactCap();
    if ((self.factCount + 1) * 10 >= self.hashCap * 7) {
      self.rehashFacts(self.hashCap * 2);
    }
    let fid: i32 = self.factCount;
    self.factCount = fid + 1;
    self.factS[fid] = s;
    self.factP[fid] = p;
    self.factO[fid] = o;
    self.factState[fid] = TripleState.Absent as i32;
    self.assertCount[fid] = 0;
    self.deriveCount[fid] = 0;
    self.supHeadOcc[fid] = -1;

    let mask: i32 = self.hashCap - 1;
    let slot: i32 = hashTriple(s, p, o) & mask;
    while (self.hashBuckets[slot] != 0) slot = (slot + 1) & mask;
    self.hashBuckets[slot] = fid + 1;
    return fid as FactId;
  }

  fn pushOverDeleted(self: ptr<DredEngine>, fid: i32): void {
    if (self.overDeletedCount >= self.overDeletedCap) {
      let nc: i32 = self.overDeletedCap * 2;
      let nq: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.overDeletedCount; i += 1) nq[i] = self.overDeletedQueue[i];
      self.overDeletedQueue = nq;
      self.overDeletedCap = nc;
    }
    self.overDeletedQueue[self.overDeletedCount] = fid;
    self.overDeletedCount += 1;
  }

  fn pushCandidate(self: ptr<DredEngine>, fid: i32): void {
    if (self.candidateCount >= self.candidateCap) {
      let nc: i32 = self.candidateCap * 2;
      let nq: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.candidateCount; i += 1) nq[i] = self.candidateQueue[i];
      self.candidateQueue = nq;
      self.candidateCap = nc;
    }
    self.candidateQueue[self.candidateCount] = fid;
    self.candidateCount += 1;
  }

  fn insertFact(self: ptr<DredEngine>, s: i32, p: i32, o: i32): bool {
    let fid: i32 = self.getOrCreateFact(s, p, o) as i32;
    let prevTotal: i32 = self.assertCount[fid] + self.deriveCount[fid];
    self.assertCount[fid] = self.assertCount[fid] + 1;
    self.factState[fid] = TripleState.Asserted as i32;
    return prevTotal == 0;
  }

  fn hasActiveEdge(self: ptr<DredEngine>, headFact: i32, supSorted: ptr<i32>, supLen: i32): i32 {
    if (supLen <= 0) return -1;
    let firstSup: i32 = supSorted[0];
    let occ: i32 = self.supHeadOcc[firstSup];
    while (occ >= 0) {
      let eid: i32 = self.occEdgeId[occ];
      if (self.edgeActive[eid] != (0 as u8) && self.edgeDerivedFact[eid] == headFact && self.edgeSupLen[eid] == supLen) {
        let off: i32 = self.edgeSupOffset[eid];
        let same: bool = true;
        for (let k: i32 = 0; k < supLen; k += 1) {
          if (self.supPool[off + k] != supSorted[k]) {
            same = false;
            break;
          }
        }
        if (same) return eid;
      }
      occ = self.occNext[occ];
    }
    return -1;
  }

  fn addOccurrence(self: ptr<DredEngine>, supFid: i32, eid: i32): void {
    if (self.occCount >= self.occCap) {
      let nc: i32 = self.occCap * 2;
      let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.occCount; i += 1) {
        ne[i] = self.occEdgeId[i];
        nn[i] = self.occNext[i];
      }
      self.occEdgeId = ne;
      self.occNext = nn;
      self.occCap = nc;
    }
    let idx: i32 = self.occCount;
    self.occCount = idx + 1;
    self.occEdgeId[idx] = eid;
    self.occNext[idx] = self.supHeadOcc[supFid];
    self.supHeadOcc[supFid] = idx;
  }

  fn recordDerivation(self: ptr<DredEngine>, headFact: FactId, supFacts: ptr<i32>, supCount: i32): bool {
    let hFid: i32 = headFact as i32;
    if (hFid < 0 || hFid >= self.factCount || supCount <= 0 || (supFacts as usize) == 0) return false;

    let okEdge: bool = true;
    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let sorted: ptr<i32> = sc.allocI32(supCount);
      let sortedLen: i32 = 0;
      for (let i: i32 = 0; i < supCount; i += 1) {
        let sf: i32 = supFacts[i];
        if (sf == hFid || sf < 0 || sf >= self.factCount) {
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
        if (self.hasActiveEdge(hFid, sorted, sortedLen) >= 0) {
          okEdge = false;
        }
      }
      if (okEdge) {
        if (self.edgeCount >= self.edgeCap) {
          let nc: i32 = self.edgeCap * 2;
          let nDf: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          let nSo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          let nSl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          let nAc: ptr<u8> = stdAlloc(nc) as ptr<u8>;
          for (let i: i32 = 0; i < self.edgeCount; i += 1) {
            nDf[i] = self.edgeDerivedFact[i];
            nSo[i] = self.edgeSupOffset[i];
            nSl[i] = self.edgeSupLen[i];
            nAc[i] = self.edgeActive[i];
          }
          self.edgeDerivedFact = nDf;
          self.edgeSupOffset = nSo;
          self.edgeSupLen = nSl;
          self.edgeActive = nAc;
          self.edgeCap = nc;
        }

        if (self.supPoolLen + sortedLen > self.supPoolCap) {
          let nc: i32 = (self.supPoolCap + sortedLen) * 2;
          let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
          for (let i: i32 = 0; i < self.supPoolLen; i += 1) np[i] = self.supPool[i];
          self.supPool = np;
          self.supPoolCap = nc;
        }

        let eid: i32 = self.edgeCount;
        self.edgeCount = eid + 1;
        let off: i32 = self.supPoolLen;
        self.supPoolLen = off + sortedLen;
        for (let i: i32 = 0; i < sortedLen; i += 1) {
          self.supPool[off + i] = sorted[i];
          self.addOccurrence(sorted[i], eid);
        }
        self.edgeDerivedFact[eid] = hFid;
        self.edgeSupOffset[eid] = off;
        self.edgeSupLen[eid] = sortedLen;
        self.edgeActive[eid] = 1 as u8;
      }
    }
    if (!okEdge) return false;

    let prevTotal: i32 = self.assertCount[hFid] + self.deriveCount[hFid];
    self.deriveCount[hFid] = self.deriveCount[hFid] + 1;
    if (self.assertCount[hFid] == 0) {
      let curSt: TripleState = self.factState[hFid] as TripleState;
      match (curSt) {
        OverDeleted => { self.factState[hFid] = TripleState.Rederived as i32; },
        Absent => { self.factState[hFid] = TripleState.Derived as i32; },
        _ => {},
      }
    }
    return prevTotal == 0;
  }

  fn recordDerivationTriple(self: ptr<DredEngine>, s: i32, p: i32, o: i32, supFacts: ptr<i32>, supCount: i32): bool {
    let headFid: FactId = self.getOrCreateFact(s, p, o);
    return self.recordDerivation(headFid, supFacts, supCount);
  }

  fn addRule(
    self: ptr<DredEngine>,
    headPred: i32,
    b1Pred: i32,
    b2Pred: i32,
    j1: i32,
    j2: i32,
    h1: i32,
    h2: i32,
    h3: i32
  ): i32 {
    if (self.ruleCount >= self.ruleCap) {
      let nc: i32 = self.ruleCap * 2;
      let nr: ptr<DredRule> = stdAlloc(nc * (sizeof(DredRule) as i32)) as ptr<DredRule>;
      for (let i: i32 = 0; i < self.ruleCount; i += 1) nr[i] = self.rulesPtr[i];
      self.rulesPtr = nr;
      self.ruleCap = nc;
    }
    let idx: i32 = self.ruleCount;
    self.ruleCount = idx + 1;
    self.rulesPtr[idx] = DredRule {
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

  fn deactivateEdge(self: ptr<DredEngine>, eid: i32): i32 {
    if (self.edgeActive[eid] == (0 as u8)) return -1;
    self.edgeActive[eid] = 0 as u8;
    let derivedFid: i32 = self.edgeDerivedFact[eid];
    if (self.deriveCount[derivedFid] > 0) {
      self.deriveCount[derivedFid] = self.deriveCount[derivedFid] - 1;
    }
    return derivedFid;
  }

  // Delete an assertion and over-delete dependent derivations via O(delta) hyperedge BFS.
  fn deleteFact(self: ptr<DredEngine>, s: i32, p: i32, o: i32): i32 {
    let fid: i32 = self.findFact(s, p, o) as i32;
    if (fid < 0 || self.assertCount[fid] <= 0) return 0;

    self.assertCount[fid] = self.assertCount[fid] - 1;
    let totalAfter: i32 = self.assertCount[fid] + self.deriveCount[fid];
    if (totalAfter > 0) {
      if (self.assertCount[fid] == 0) {
        self.factState[fid] = TripleState.Derived as i32;
        self.pushCandidate(fid);
      }
      return 0;
    }

    let overDeletedNow: i32 = 0;
    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let bfsQueue: ptr<i32> = sc.allocI32(self.factCount + 16);
      let qHead: i32 = 0;
      let qTail: i32 = 0;
      self.factState[fid] = TripleState.OverDeleted as i32;
      self.pushOverDeleted(fid);
      bfsQueue[qTail] = fid;
      qTail += 1;
      overDeletedNow += 1;

      while (qHead < qTail) {
        let deadFid: i32 = bfsQueue[qHead];
        qHead += 1;
        let occ: i32 = self.supHeadOcc[deadFid];
        while (occ >= 0) {
          let eid: i32 = self.occEdgeId[occ];
          if (self.edgeActive[eid] != (0 as u8)) {
            let derivedFid: i32 = self.deactivateEdge(eid);
            if (derivedFid >= 0) {
              let tot: i32 = self.assertCount[derivedFid] + self.deriveCount[derivedFid];
              if (tot == 0 && self.factState[derivedFid] != (TripleState.OverDeleted as i32)) {
                self.factState[derivedFid] = TripleState.OverDeleted as i32;
                self.pushOverDeleted(derivedFid);
                bfsQueue[qTail] = derivedFid;
                qTail += 1;
                overDeletedNow += 1;
              } else if (self.assertCount[derivedFid] == 0 && self.deriveCount[derivedFid] > 0) {
                self.pushCandidate(derivedFid);
              }
            }
          }
          occ = self.occNext[occ];
        }
      }
    }
    return overDeletedNow;
  }

  fn factArg(self: ptr<DredEngine>, fid: i32, slot: i32): i32 {
    if (slot == 1) return self.factS[fid];
    if (slot == 2) return self.factP[fid];
    if (slot == 3) return self.factO[fid];
    return 0;
  }

  fn pickHeadArg(self: ptr<DredEngine>, src: i32, f1: i32, f2: i32): i32 {
    if (src == 0) return 0;
    if (src >= 1 && src <= 3) return self.factArg(f1, src);
    if (src >= 4 && src <= 6 && f2 >= 0) return self.factArg(f2, src - 3);
    return 0;
  }

  fn isLiveState(st: i32): bool {
    return st == (TripleState.Asserted as i32) || st == (TripleState.Derived as i32) || st == (TripleState.Rederived as i32);
  }

  fn fireRulesPass(self: ptr<DredEngine>): i32 {
    if (self.ruleCount <= 0) return 0;
    let totalNew: i32 = 0;
    let sup2: ptr<i32> = stdAlloc(8) as ptr<i32>;
    let iter: i32 = 0;
    while (iter < 64) {
      let roundNew: i32 = 0;
      let curFacts: i32 = self.factCount;
      for (let ri: i32 = 0; ri < self.ruleCount; ri += 1) {
        let r: DredRule = self.rulesPtr[ri];
        for (let i: i32 = 0; i < curFacts; i += 1) {
          if (self.factP[i] != r.b1Pred || !DredEngine.isLiveState(self.factState[i])) continue;
          if (r.b2Pred < 0) {
            let hs: i32 = self.pickHeadArg(r.h1Src, i, -1);
            let ho: i32 = self.pickHeadArg(r.h3Src, i, -1);
            sup2[0] = i;
            if (self.recordDerivationTriple(hs, r.headPred, ho, sup2, 1)) {
              roundNew += 1;
            }
          } else {
            for (let j: i32 = 0; j < curFacts; j += 1) {
              if (self.factP[j] != r.b2Pred || !DredEngine.isLiveState(self.factState[j])) continue;
              let ok: bool = (r.join1Slot1 == 0) || (self.factArg(i, r.join1Slot1) == self.factArg(j, r.join1Slot2));
              if (ok) {
                let hs: i32 = self.pickHeadArg(r.h1Src, i, j);
                let ho: i32 = self.pickHeadArg(r.h3Src, i, j);
                sup2[0] = i;
                sup2[1] = j;
                if (self.recordDerivationTriple(hs, r.headPred, ho, sup2, 2)) {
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
  fn recompute(self: ptr<DredEngine>): i32 {
    let rederivedCount: i32 = 0;

    // 1. Fire registered rules to discover alternative derivations from surviving facts
    self.fireRulesPass();

    // 2. Grounding pass from Asserted facts across all active hyperedges (eliminates self-cycles)
    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let nFacts: i32 = self.factCount;
      let grounded: ptr<u8> = sc.allocU8(nFacts + 1);
      let gQueue: ptr<i32> = sc.allocI32(nFacts + 1);
      let gHead: i32 = 0;
      let gTail: i32 = 0;

      for (let i: i32 = 0; i < nFacts; i += 1) {
        if (self.assertCount[i] > 0) {
          grounded[i] = 1 as u8;
          self.factState[i] = TripleState.Asserted as i32;
          gQueue[gTail] = i;
          gTail += 1;
        } else {
          grounded[i] = 0 as u8;
        }
      }

      let nEdges: i32 = self.edgeCount;
      let edgeRem: ptr<i32> = sc.allocI32(nEdges + 1);
      for (let e: i32 = 0; e < nEdges; e += 1) {
        if (self.edgeActive[e] == (0 as u8)) {
          edgeRem[e] = -1;
          continue;
        }
        let off: i32 = self.edgeSupOffset[e];
        let slen: i32 = self.edgeSupLen[e];
        let missing: i32 = 0;
        for (let k: i32 = 0; k < slen; k += 1) {
          if (grounded[self.supPool[off + k]] == (0 as u8)) missing += 1;
        }
        edgeRem[e] = missing;
        if (missing == 0) {
          let headFid: i32 = self.edgeDerivedFact[e];
          if (grounded[headFid] == (0 as u8)) {
            grounded[headFid] = 1 as u8;
            gQueue[gTail] = headFid;
            gTail += 1;
          }
        }
      }

      while (gHead < gTail) {
        let gFid: i32 = gQueue[gHead];
        gHead += 1;
        let occ: i32 = self.supHeadOcc[gFid];
        while (occ >= 0) {
          let eid: i32 = self.occEdgeId[occ];
          if (edgeRem[eid] > 0) {
            edgeRem[eid] = edgeRem[eid] - 1;
            if (edgeRem[eid] == 0) {
              let headFid: i32 = self.edgeDerivedFact[eid];
              if (grounded[headFid] == (0 as u8)) {
                grounded[headFid] = 1 as u8;
                gQueue[gTail] = headFid;
                gTail += 1;
              }
            }
          }
          occ = self.occNext[occ];
        }
      }

      // Prune ALL ungrounded facts (including ungrounded self-cycles) and mark grounded OverDeleted as Rederived
      for (let i: i32 = 0; i < self.overDeletedCount; i += 1) {
        let fid: i32 = self.overDeletedQueue[i];
        if (grounded[fid] != (0 as u8) && self.assertCount[fid] == 0) {
          self.factState[fid] = TripleState.Rederived as i32;
        }
      }

      for (let i: i32 = 0; i < nFacts; i += 1) {
        if (grounded[i] == (0 as u8) && self.assertCount[i] == 0) {
          self.factState[i] = TripleState.Absent as i32;
          self.deriveCount[i] = 0;
        } else if (self.factState[i] == (TripleState.Rederived as i32)) {
          rederivedCount += 1;
        }
      }

      // Deactivate any edges whose head ended up ungrounded
      for (let e: i32 = 0; e < nEdges; e += 1) {
        if (self.edgeActive[e] != (0 as u8)) {
          let headFid: i32 = self.edgeDerivedFact[e];
          if (grounded[headFid] == (0 as u8)) {
            self.edgeActive[e] = 0 as u8;
          }
        }
      }
    }

    self.overDeletedCount = 0;
    self.candidateCount = 0;
    return rederivedCount;
  }

  fn isSupported(self: ptr<DredEngine>, s: i32, p: i32, o: i32): bool {
    let fid: i32 = self.findFact(s, p, o) as i32;
    if (fid < 0) return false;
    return DredEngine.isLiveState(self.factState[fid]);
  }

  fn getState(self: ptr<DredEngine>, s: i32, p: i32, o: i32): TripleState {
    let fid: i32 = self.findFact(s, p, o) as i32;
    if (fid < 0) return TripleState.Absent;
    return self.factState[fid] as TripleState;
  }

  fn getSupportCount(self: ptr<DredEngine>, s: i32, p: i32, o: i32): i32 {
    let fid: i32 = self.findFact(s, p, o) as i32;
    if (fid < 0) return 0;
    return self.assertCount[fid] + self.deriveCount[fid];
  }

  fn liveCount(self: ptr<DredEngine>): i32 {
    let cnt: i32 = 0;
    for (let i: i32 = 0; i < self.factCount; i += 1) {
      if (DredEngine.isLiveState(self.factState[i])) cnt += 1;
    }
    return cnt;
  }

  fn clear(self: ptr<DredEngine>): void {
    self.factCount = 0;
    self.edgeCount = 0;
    self.supPoolLen = 0;
    self.occCount = 0;
    self.overDeletedCount = 0;
    self.candidateCount = 0;
    for (let i: i32 = 0; i < self.hashCap; i += 1) self.hashBuckets[i] = 0;
    for (let i: i32 = 0; i < self.factCap; i += 1) self.supHeadOcc[i] = -1;
  }
}
