// SPDX-License-Identifier: AGPL-3.0-or-later
// 6-Way Covering Triple Index, Cost-Based SPARQL BGP Join Engine,
// SPARQL 1.1 Property Paths, SWRL Rule Evaluator, and Turtle/N-Triples RDF Export.
// Ported from packages/ontology/src/{bgp-engine,rdf_export,swrl-engine}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufSlice, stdBufStr } from "../text/buf";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../text/interner";

export newtype RdfTermId = i32;
export newtype TripleId = i32;

export enum PropertyPathOp {
  Direct = 0,
  Inverse = 1,
  Star = 2,
  Plus = 3,
  InversePlus = 4,
  Sequence = 5,
  Alternation = 6,
}

export enum RdfFormat {
  Turtle = 0,
  NTriples = 1,
}

export enum SwrlAtomKind {
  ClassAtom = 0,
  IndividualPropertyAtom = 1,
  DataPropertyAtom = 2,
  SameIndividualAtom = 3,
  DifferentIndividualsAtom = 4,
  BuiltInAtom = 5,
}

export enum SwrlBuiltInOp {
  SwrlAdd = 0,
  SwrlSubtract = 1,
  SwrlMultiply = 2,
  SwrlDivide = 3,
  SwrlEqual = 4,
  SwrlNotEqual = 5,
  SwrlLessThan = 6,
  SwrlLessThanOrEqual = 7,
  SwrlGreaterThan = 8,
  SwrlGreaterThanOrEqual = 9,
  SwrlStringConcat = 10,
}

export struct TriplePattern {
  s: i32; // >0 = concrete RdfTermId, <0 = variable -(slot + 1)
  p: i32;
  o: i32;
}

export struct BgpResult {
  varCount: i32;
  rowCount: i32;
  rowCap: i32;
  stride: i32;
  bindings: ptr<i32>;

  fn create(varCount: i32, initRows: i32): ptr<BgpResult> {
    let st: i32 = varCount > 1 ? varCount : 1;
    let rc: i32 = initRows > 16 ? initRows : 32;
    let r: ptr<BgpResult> = stdAlloc(sizeof(BgpResult) as i32) as ptr<BgpResult>;
    r.varCount = varCount;
    r.rowCount = 0;
    r.rowCap = rc;
    r.stride = st;
    r.bindings = stdAlloc(rc * st * 4) as ptr<i32>;
    return r;
  }

  fn pushRow(self: ptr<BgpResult>, rowPtr: ptr<i32>): void {
    if (self.rowCount >= self.rowCap) {
      let nc: i32 = self.rowCap * 2;
      let nb: ptr<i32> = stdAlloc(nc * self.stride * 4) as ptr<i32>;
      let total: i32 = self.rowCount * self.stride;
      for (let i: i32 = 0; i < total; i += 1) nb[i] = self.bindings[i];
      self.bindings = nb;
      self.rowCap = nc;
    }
    let off: i32 = self.rowCount * self.stride;
    for (let i: i32 = 0; i < self.stride; i += 1) {
      self.bindings[off + i] = rowPtr[i];
    }
    self.rowCount += 1;
  }

  fn count(self: ptr<BgpResult>): i32 {
    return self.rowCount;
  }

  fn getBinding(self: ptr<BgpResult>, row: i32, varSlot: i32): RdfTermId {
    if (row < 0 || row >= self.rowCount || varSlot < 0 || varSlot >= self.stride) return 0 as RdfTermId;
    return self.bindings[row * self.stride + varSlot] as RdfTermId;
  }
}

@no_gc
export fn bgpVar(slot: i32): i32 {
  return -(slot + 1);
}

@no_gc
function hash1(a: i32): i32 {
  let h: i32 = a * 73856093;
  return h & 0x7fffffff;
}

@no_gc
function hash2(a: i32, b: i32): i32 {
  let h: i32 = (a * 73856093) ^ (b * 19349663);
  return h & 0x7fffffff;
}

@no_gc
function hash3(a: i32, b: i32, c: i32): i32 {
  let h: i32 = (a * 73856093) ^ (b * 19349663) ^ (c * 83492791);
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

// Open-addressed (k1, k2) -> (headTripleIdx, liveCount) map for the 6 covering indices
struct BucketMap {
  cap: i32;
  count: i32;
  k1: ptr<i32>;
  k2: ptr<i32>;
  heads: ptr<i32>;
  counts: ptr<i32>;

  fn create(initCap: i32): ptr<BucketMap> {
    let c: i32 = nextPow2(initCap);
    let m: ptr<BucketMap> = stdAlloc(sizeof(BucketMap) as i32) as ptr<BucketMap>;
    m.cap = c;
    m.count = 0;
    m.k1 = stdAlloc(c * 4) as ptr<i32>;
    m.k2 = stdAlloc(c * 4) as ptr<i32>;
    m.heads = stdAlloc(c * 4) as ptr<i32>;
    m.counts = stdAlloc(c * 4) as ptr<i32>;
    for (let i: i32 = 0; i < c; i += 1) {
      m.k1[i] = 0;
      m.k2[i] = 0;
      m.heads[i] = -1;
      m.counts[i] = 0;
    }
    return m;
  }

  fn clear(self: ptr<BucketMap>): void {
    self.count = 0;
    for (let i: i32 = 0; i < self.cap; i += 1) {
      self.k1[i] = 0;
      self.k2[i] = 0;
      self.heads[i] = -1;
      self.counts[i] = 0;
    }
  }

  fn rehash(self: ptr<BucketMap>, newCap: i32): void {
    let nk1: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nk2: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nh: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    let nc: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < newCap; i += 1) {
      nk1[i] = 0;
      nk2[i] = 0;
      nh[i] = -1;
      nc[i] = 0;
    }
    let mask: i32 = newCap - 1;
    for (let i: i32 = 0; i < self.cap; i += 1) {
      if (self.k1[i] != 0) {
        let slot: i32 = hash2(self.k1[i], self.k2[i]) & mask;
        while (nk1[slot] != 0) slot = (slot + 1) & mask;
        nk1[slot] = self.k1[i];
        nk2[slot] = self.k2[i];
        nh[slot] = self.heads[i];
        nc[slot] = self.counts[i];
      }
    }
    self.k1 = nk1;
    self.k2 = nk2;
    self.heads = nh;
    self.counts = nc;
    self.cap = newCap;
  }

  fn findSlot(self: ptr<BucketMap>, a: i32, b: i32): i32 {
    let mask: i32 = self.cap - 1;
    let slot: i32 = hash2(a, b) & mask;
    let guard: i32 = 0;
    while (guard < self.cap) {
      if (self.k1[slot] == 0) return -1;
      if (self.k1[slot] == a && self.k2[slot] == b) return slot;
      slot = (slot + 1) & mask;
      guard += 1;
    }
    return -1;
  }

  fn insertHead(self: ptr<BucketMap>, a: i32, b: i32, tripleIdx: i32, nextArr: ptr<i32>): void {
    if ((self.count + 1) * 10 >= self.cap * 7) {
      self.rehash(self.cap * 2);
    }
    let mask: i32 = self.cap - 1;
    let slot: i32 = hash2(a, b) & mask;
    while (self.k1[slot] != 0 && !(self.k1[slot] == a && self.k2[slot] == b)) {
      slot = (slot + 1) & mask;
    }
    if (self.k1[slot] == 0) {
      self.k1[slot] = a;
      self.k2[slot] = b;
      self.heads[slot] = -1;
      self.counts[slot] = 0;
      self.count += 1;
    }
    nextArr[tripleIdx] = self.heads[slot];
    self.heads[slot] = tripleIdx;
    self.counts[slot] = self.counts[slot] + 1;
  }
}

export struct BgpIndex {
  interner: ptr<StringInterner>;
  scratch: ptr<ScratchPool>;

  // SoA triples
  tripleCount: i32;
  tripleCap: i32;
  liveCount: i32;
  triS: ptr<i32>;
  triP: ptr<i32>;
  triO: ptr<i32>;
  triAlive: ptr<u8>;
  triIsLit: ptr<u8>;

  // Exact SPO hash table: 0 = empty, -1 = tombstone, >0 = tripleIdx + 1
  exactBuckets: ptr<i32>;
  exactCap: i32;

  // 6 covering indices (linked-list next arrays + BucketMaps)
  nextSP: ptr<i32>;
  nextPO: ptr<i32>;
  nextSO: ptr<i32>;
  nextP: ptr<i32>;
  nextS: ptr<i32>;
  nextO: ptr<i32>;

  bySubjPred: ptr<BucketMap>;
  byPredObj: ptr<BucketMap>;
  bySubjObj: ptr<BucketMap>;
  byPred: ptr<BucketMap>;
  bySubj: ptr<BucketMap>;
  byObj: ptr<BucketMap>;

  rdfTypeId: RdfTermId;
  rdfsSubClassId: RdfTermId;

  fn create(initCap: i32): ptr<BgpIndex> {
    let tc: i32 = initCap > 32 ? initCap : 256;
    let ec: i32 = nextPow2(tc * 2);
    let idx: ptr<BgpIndex> = stdAlloc(sizeof(BgpIndex) as i32) as ptr<BgpIndex>;
    idx.interner = stringInternerNew(0, 256, 8192) as ptr<StringInterner>;
    idx.scratch = scratchPoolNew(16384);

    idx.tripleCount = 0;
    idx.tripleCap = tc;
    idx.liveCount = 0;
    idx.triS = stdAlloc(tc * 4) as ptr<i32>;
    idx.triP = stdAlloc(tc * 4) as ptr<i32>;
    idx.triO = stdAlloc(tc * 4) as ptr<i32>;
    idx.triAlive = stdAlloc(tc) as ptr<u8>;
    idx.triIsLit = stdAlloc(tc) as ptr<u8>;

    idx.exactCap = ec;
    idx.exactBuckets = stdAlloc(ec * 4) as ptr<i32>;
    for (let i: i32 = 0; i < ec; i += 1) idx.exactBuckets[i] = 0;

    idx.nextSP = stdAlloc(tc * 4) as ptr<i32>;
    idx.nextPO = stdAlloc(tc * 4) as ptr<i32>;
    idx.nextSO = stdAlloc(tc * 4) as ptr<i32>;
    idx.nextP = stdAlloc(tc * 4) as ptr<i32>;
    idx.nextS = stdAlloc(tc * 4) as ptr<i32>;
    idx.nextO = stdAlloc(tc * 4) as ptr<i32>;

    idx.bySubjPred = BucketMap.create(tc);
    idx.byPredObj = BucketMap.create(tc);
    idx.bySubjObj = BucketMap.create(tc);
    idx.byPred = BucketMap.create(tc);
    idx.bySubj = BucketMap.create(tc);
    idx.byObj = BucketMap.create(tc);

    idx.rdfTypeId = idx.intern("rdf:type" as usize, 8);
    idx.rdfsSubClassId = idx.intern("rdfs:subClassOf" as usize, 15);
    return idx;
  }

  fn intern(self: ptr<BgpIndex>, p: usize, len: i32): RdfTermId {
    let raw: i32 = stringInternerIntern(self.interner as usize, p, len);
    return (raw >= 0 ? raw + 1 : 0) as RdfTermId;
  }

  fn termPtr(self: ptr<BgpIndex>, id: RdfTermId): usize {
    let raw: i32 = (id as i32) - 1;
    if (raw < 0) return 0;
    return stringInternerPtr(self.interner as usize, raw);
  }

  fn termLen(self: ptr<BgpIndex>, id: RdfTermId): i32 {
    let raw: i32 = (id as i32) - 1;
    if (raw < 0) return 0;
    return stringInternerLen(self.interner as usize, raw);
  }

  fn rehashExact(self: ptr<BgpIndex>, newCap: i32): void {
    let nb: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < newCap; i += 1) nb[i] = 0;
    let mask: i32 = newCap - 1;
    for (let t: i32 = 0; t < self.tripleCount; t += 1) {
      if (self.triAlive[t] == (0 as u8)) continue;
      let slot: i32 = hash3(self.triS[t], self.triP[t], self.triO[t]) & mask;
      while (nb[slot] != 0) slot = (slot + 1) & mask;
      nb[slot] = t + 1;
    }
    self.exactBuckets = nb;
    self.exactCap = newCap;
  }

  fn ensureTripleCap(self: ptr<BgpIndex>): void {
    if (self.tripleCount < self.tripleCap) return;
    let nc: i32 = self.tripleCap * 2;
    let nS: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nA: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nL: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nSP: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nSO: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.tripleCount; i += 1) {
      nS[i] = self.triS[i];
      nP[i] = self.triP[i];
      nO[i] = self.triO[i];
      nA[i] = self.triAlive[i];
      nL[i] = self.triIsLit[i];
      nSP[i] = self.nextSP[i];
      nPO[i] = self.nextPO[i];
      nSO[i] = self.nextSO[i];
      np[i] = self.nextP[i];
      ns[i] = self.nextS[i];
      no[i] = self.nextO[i];
    }
    self.triS = nS;
    self.triP = nP;
    self.triO = nO;
    self.triAlive = nA;
    self.triIsLit = nL;
    self.nextSP = nSP;
    self.nextPO = nPO;
    self.nextSO = nSO;
    self.nextP = np;
    self.nextS = ns;
    self.nextO = no;
    self.tripleCap = nc;
  }

  fn findExactSlot(self: ptr<BgpIndex>, s: i32, p: i32, o: i32): i32 {
    let mask: i32 = self.exactCap - 1;
    let slot: i32 = hash3(s, p, o) & mask;
    let guard: i32 = 0;
    while (guard < self.exactCap) {
      let entry: i32 = self.exactBuckets[slot];
      if (entry == 0) return -1;
      if (entry > 0) {
        let tid: i32 = entry - 1;
        if (self.triAlive[tid] != (0 as u8) && self.triS[tid] == s && self.triP[tid] == p && self.triO[tid] == o) {
          return slot;
        }
      }
      slot = (slot + 1) & mask;
      guard += 1;
    }
    return -1;
  }

  fn hasFact(self: ptr<BgpIndex>, s: i32, p: i32, o: i32): bool {
    return self.findExactSlot(s, p, o) >= 0;
  }

  fn addFact(self: ptr<BgpIndex>, s: i32, p: i32, o: i32, isLiteral: bool): bool {
    if (s <= 0 || p <= 0 || o <= 0) return false;
    if (self.findExactSlot(s, p, o) >= 0) return false;
    self.ensureTripleCap();
    if ((self.tripleCount + 1) * 10 >= self.exactCap * 7) {
      self.rehashExact(self.exactCap * 2);
    }

    let tid: i32 = self.tripleCount;
    self.tripleCount = tid + 1;
    self.liveCount += 1;
    self.triS[tid] = s;
    self.triP[tid] = p;
    self.triO[tid] = o;
    self.triAlive[tid] = 1 as u8;
    self.triIsLit[tid] = (isLiteral ? 1 : 0) as u8;

    let mask: i32 = self.exactCap - 1;
    let slot: i32 = hash3(s, p, o) & mask;
    while (self.exactBuckets[slot] > 0) slot = (slot + 1) & mask;
    self.exactBuckets[slot] = tid + 1;

    self.bySubjPred.insertHead(s, p, tid, self.nextSP);
    self.byPredObj.insertHead(p, o, tid, self.nextPO);
    self.bySubjObj.insertHead(s, o, tid, self.nextSO);
    self.byPred.insertHead(p, 0, tid, self.nextP);
    self.bySubj.insertHead(s, 0, tid, self.nextS);
    self.byObj.insertHead(o, 0, tid, self.nextO);
    return true;
  }

  fn addTriple(self: ptr<BgpIndex>, s: i32, p: i32, o: i32): bool {
    return self.addFact(s, p, o, false);
  }

  fn removeFact(self: ptr<BgpIndex>, s: i32, p: i32, o: i32): bool {
    let slot: i32 = self.findExactSlot(s, p, o);
    if (slot < 0) return false;
    let tid: i32 = self.exactBuckets[slot] - 1;
    self.exactBuckets[slot] = -1;
    self.triAlive[tid] = 0 as u8;
    self.liveCount -= 1;

    let spSlot: i32 = self.bySubjPred.findSlot(s, p);
    if (spSlot >= 0 && self.bySubjPred.counts[spSlot] > 0) self.bySubjPred.counts[spSlot] -= 1;
    let poSlot: i32 = self.byPredObj.findSlot(p, o);
    if (poSlot >= 0 && self.byPredObj.counts[poSlot] > 0) self.byPredObj.counts[poSlot] -= 1;
    let soSlot: i32 = self.bySubjObj.findSlot(s, o);
    if (soSlot >= 0 && self.bySubjObj.counts[soSlot] > 0) self.bySubjObj.counts[soSlot] -= 1;
    let pSlot: i32 = self.byPred.findSlot(p, 0);
    if (pSlot >= 0 && self.byPred.counts[pSlot] > 0) self.byPred.counts[pSlot] -= 1;
    let sSlot: i32 = self.bySubj.findSlot(s, 0);
    if (sSlot >= 0 && self.bySubj.counts[sSlot] > 0) self.bySubj.counts[sSlot] -= 1;
    let oSlot: i32 = self.byObj.findSlot(o, 0);
    if (oSlot >= 0 && self.byObj.counts[oSlot] > 0) self.byObj.counts[oSlot] -= 1;

    if (self.tripleCount > 2048 && (self.tripleCount - self.liveCount) * 4 > self.tripleCount) {
      self.compact();
    }
    return true;
  }

  fn compact(self: ptr<BgpIndex>): i32 {
    let dead: i32 = self.tripleCount - self.liveCount;
    if (dead <= 0) return 0;
    self.bySubjPred.clear();
    self.byPredObj.clear();
    self.bySubjObj.clear();
    self.byPred.clear();
    self.bySubj.clear();
    self.byObj.clear();

    let w: i32 = 0;
    for (let r: i32 = 0; r < self.tripleCount; r += 1) {
      if (self.triAlive[r] == (0 as u8)) continue;
      let s: i32 = self.triS[r];
      let p: i32 = self.triP[r];
      let o: i32 = self.triO[r];
      self.triS[w] = s;
      self.triP[w] = p;
      self.triO[w] = o;
      self.triAlive[w] = 1 as u8;
      self.triIsLit[w] = self.triIsLit[r];
      self.bySubjPred.insertHead(s, p, w, self.nextSP);
      self.byPredObj.insertHead(p, o, w, self.nextPO);
      self.bySubjObj.insertHead(s, o, w, self.nextSO);
      self.byPred.insertHead(p, 0, w, self.nextP);
      self.bySubj.insertHead(s, 0, w, self.nextS);
      self.byObj.insertHead(o, 0, w, self.nextO);
      w += 1;
    }
    self.tripleCount = w;
    self.liveCount = w;
    self.rehashExact(self.exactCap);
    return dead;
  }

  fn estimateCardinality(self: ptr<BgpIndex>, s: i32, p: i32, o: i32): i32 {
    if (s > 0 && p > 0 && o > 0) return self.hasFact(s, p, o) ? 1 : 0;
    if (s > 0 && p > 0) {
      let sl: i32 = self.bySubjPred.findSlot(s, p);
      return sl >= 0 ? self.bySubjPred.counts[sl] : 0;
    }
    if (p > 0 && o > 0) {
      let sl: i32 = self.byPredObj.findSlot(p, o);
      return sl >= 0 ? self.byPredObj.counts[sl] : 0;
    }
    if (s > 0 && o > 0) {
      let sl: i32 = self.bySubjObj.findSlot(s, o);
      return sl >= 0 ? self.bySubjObj.counts[sl] : 0;
    }
    if (p > 0) {
      let sl: i32 = self.byPred.findSlot(p, 0);
      return sl >= 0 ? self.byPred.counts[sl] : 0;
    }
    if (s > 0) {
      let sl: i32 = self.bySubj.findSlot(s, 0);
      return sl >= 0 ? self.bySubj.counts[sl] : 0;
    }
    if (o > 0) {
      let sl: i32 = self.byObj.findSlot(o, 0);
      return sl >= 0 ? self.byObj.counts[sl] : 0;
    }
    return self.liveCount;
  }

  fn bgpJoin(
    self: ptr<BgpIndex>,
    patterns: ptr<TriplePattern>,
    patternCount: i32,
    maxVars: i32
  ): ptr<BgpResult> {
    let nv: i32 = maxVars > 1 ? maxVars : 1;
    let res: ptr<BgpResult> = BgpResult.create(nv, 32);
    if (patternCount <= 0 || (patterns as usize) == 0) return res;

    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      // 1. Selectivity-guided pattern reordering
      let used: ptr<u8> = sc.allocU8(patternCount);
      let order: ptr<i32> = sc.allocI32(patternCount);
      let boundVars: ptr<u8> = sc.allocU8(nv + 1);
      for (let i: i32 = 0; i < patternCount; i += 1) used[i] = 0 as u8;
      for (let i: i32 = 0; i <= nv; i += 1) boundVars[i] = 0 as u8;

      for (let step: i32 = 0; step < patternCount; step += 1) {
        let bestIdx: i32 = -1;
        let bestScore: f64 = -1.0;
        for (let i: i32 = 0; i < patternCount; i += 1) {
          if (used[i] != (0 as u8)) continue;
          let pat: TriplePattern = patterns[i];
          let sConst: bool = pat.s > 0;
          let pConst: bool = pat.p > 0;
          let oConst: bool = pat.o > 0;
          let sVar: i32 = pat.s < 0 ? ((-pat.s) - 1) : -1;
          let pVar: i32 = pat.p < 0 ? ((-pat.p) - 1) : -1;
          let oVar: i32 = pat.o < 0 ? ((-pat.o) - 1) : -1;
          let sBound: bool = sConst || (sVar >= 0 && sVar < nv && boundVars[sVar] != (0 as u8));
          let pBound: bool = pConst || (pVar >= 0 && pVar < nv && boundVars[pVar] != (0 as u8));
          let oBound: bool = oConst || (oVar >= 0 && oVar < nv && boundVars[oVar] != (0 as u8));

          let score: f64 = 0.0;
          if (sBound && pBound && oBound) {
            score = 10000.0;
          } else if (sBound && pBound) {
            let card: i32 = (sConst && pConst) ? self.estimateCardinality(pat.s, pat.p, 0) : (pConst ? self.estimateCardinality(0, pat.p, 0) : 100);
            score = 5000.0 + 1000.0 / ((card + 1) as f64);
          } else if (pBound && oBound) {
            let card: i32 = (pConst && oConst) ? self.estimateCardinality(0, pat.p, pat.o) : (pConst ? self.estimateCardinality(0, pat.p, 0) : 100);
            score = 5000.0 + 1000.0 / ((card + 1) as f64);
          } else if (sBound && oBound) {
            let card: i32 = (sConst && oConst) ? self.estimateCardinality(pat.s, 0, pat.o) : 100;
            score = 4000.0 + 1000.0 / ((card + 1) as f64);
          } else if (pBound) {
            let card: i32 = pConst ? self.estimateCardinality(0, pat.p, 0) : 500;
            score = 2000.0 + 1000.0 / ((card + 1) as f64);
          } else if (sBound) {
            let card: i32 = sConst ? self.estimateCardinality(pat.s, 0, 0) : 500;
            score = 1500.0 + 1000.0 / ((card + 1) as f64);
          } else if (oBound) {
            let card: i32 = oConst ? self.estimateCardinality(0, 0, pat.o) : 500;
            score = 1500.0 + 1000.0 / ((card + 1) as f64);
          } else {
            score = 100.0;
          }
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) bestIdx = 0;
        used[bestIdx] = 1 as u8;
        order[step] = bestIdx;
        let sel: TriplePattern = patterns[bestIdx];
        if (sel.s < 0) { let vs: i32 = (-sel.s) - 1; if (vs >= 0 && vs < nv) boundVars[vs] = 1 as u8; }
        if (sel.p < 0) { let vp: i32 = (-sel.p) - 1; if (vp >= 0 && vp < nv) boundVars[vp] = 1 as u8; }
        if (sel.o < 0) { let vo: i32 = (-sel.o) - 1; if (vo >= 0 && vo < nv) boundVars[vo] = 1 as u8; }
      }

      // 2. Multi-way covering index join using ping-pong binding tables
      let curRes: ptr<BgpResult> = BgpResult.create(nv, 32);
      let initRow: ptr<i32> = sc.allocI32(nv);
      for (let i: i32 = 0; i < nv; i += 1) initRow[i] = 0;
      curRes.pushRow(initRow);

      let workRow: ptr<i32> = sc.allocI32(nv);
      for (let step: i32 = 0; step < patternCount; step += 1) {
        let pat: TriplePattern = patterns[order[step]];
        let sVar: i32 = pat.s < 0 ? ((-pat.s) - 1) : -1;
        let pVar: i32 = pat.p < 0 ? ((-pat.p) - 1) : -1;
        let oVar: i32 = pat.o < 0 ? ((-pat.o) - 1) : -1;
        let nextRes: ptr<BgpResult> = BgpResult.create(nv, curRes.rowCount > 16 ? curRes.rowCount : 32);

        for (let bIdx: i32 = 0; bIdx < curRes.rowCount; bIdx += 1) {
          let rowOff: i32 = bIdx * curRes.stride;
          for (let k: i32 = 0; k < nv; k += 1) workRow[k] = curRes.bindings[rowOff + k];

          let sVal: i32 = sVar >= 0 ? workRow[sVar] : pat.s;
          let pVal: i32 = pVar >= 0 ? workRow[pVar] : pat.p;
          let oVal: i32 = oVar >= 0 ? workRow[oVar] : pat.o;

          if (sVal > 0 && pVal > 0 && oVal > 0) {
            if (self.hasFact(sVal, pVal, oVal)) {
              nextRes.pushRow(workRow);
            }
          } else if (sVal > 0 && pVal > 0) {
            let sl: i32 = self.bySubjPred.findSlot(sVal, pVal);
            let tid: i32 = sl >= 0 ? self.bySubjPred.heads[sl] : -1;
            while (tid >= 0) {
              if (self.triAlive[tid] != (0 as u8)) {
                workRow[oVar] = self.triO[tid];
                nextRes.pushRow(workRow);
              }
              tid = self.nextSP[tid];
            }
          } else if (pVal > 0 && oVal > 0) {
            let sl: i32 = self.byPredObj.findSlot(pVal, oVal);
            let tid: i32 = sl >= 0 ? self.byPredObj.heads[sl] : -1;
            while (tid >= 0) {
              if (self.triAlive[tid] != (0 as u8)) {
                workRow[sVar] = self.triS[tid];
                nextRes.pushRow(workRow);
              }
              tid = self.nextPO[tid];
            }
          } else if (sVal > 0 && oVal > 0) {
            let sl: i32 = self.bySubjObj.findSlot(sVal, oVal);
            let tid: i32 = sl >= 0 ? self.bySubjObj.heads[sl] : -1;
            while (tid >= 0) {
              if (self.triAlive[tid] != (0 as u8)) {
                workRow[pVar] = self.triP[tid];
                nextRes.pushRow(workRow);
              }
              tid = self.nextSO[tid];
            }
          } else if (pVal > 0) {
            let sl: i32 = self.byPred.findSlot(pVal, 0);
            let tid: i32 = sl >= 0 ? self.byPred.heads[sl] : -1;
            let sameSO: bool = sVar >= 0 && sVar == oVar;
            while (tid >= 0) {
              if (self.triAlive[tid] != (0 as u8)) {
                if (!sameSO || self.triS[tid] == self.triO[tid]) {
                  if (sVar >= 0) workRow[sVar] = self.triS[tid];
                  if (oVar >= 0) workRow[oVar] = self.triO[tid];
                  nextRes.pushRow(workRow);
                }
              }
              tid = self.nextP[tid];
            }
          } else if (sVal > 0) {
            let sl: i32 = self.bySubj.findSlot(sVal, 0);
            let tid: i32 = sl >= 0 ? self.bySubj.heads[sl] : -1;
            let samePO: bool = pVar >= 0 && pVar == oVar;
            while (tid >= 0) {
              if (self.triAlive[tid] != (0 as u8)) {
                if (!samePO || self.triP[tid] == self.triO[tid]) {
                  if (pVar >= 0) workRow[pVar] = self.triP[tid];
                  if (oVar >= 0) workRow[oVar] = self.triO[tid];
                  nextRes.pushRow(workRow);
                }
              }
              tid = self.nextS[tid];
            }
          } else if (oVal > 0) {
            let sl: i32 = self.byObj.findSlot(oVal, 0);
            let tid: i32 = sl >= 0 ? self.byObj.heads[sl] : -1;
            let sameSP: bool = sVar >= 0 && sVar == pVar;
            while (tid >= 0) {
              if (self.triAlive[tid] != (0 as u8)) {
                if (!sameSP || self.triS[tid] == self.triP[tid]) {
                  if (sVar >= 0) workRow[sVar] = self.triS[tid];
                  if (pVar >= 0) workRow[pVar] = self.triP[tid];
                  nextRes.pushRow(workRow);
                }
              }
              tid = self.nextO[tid];
            }
          } else {
            for (let tid: i32 = 0; tid < self.tripleCount; tid += 1) {
              if (self.triAlive[tid] == (0 as u8)) continue;
              if (sVar == pVar && self.triS[tid] != self.triP[tid]) continue;
              if (sVar == oVar && self.triS[tid] != self.triO[tid]) continue;
              if (pVar == oVar && self.triP[tid] != self.triO[tid]) continue;
              if (sVar >= 0) workRow[sVar] = self.triS[tid];
              if (pVar >= 0) workRow[pVar] = self.triP[tid];
              if (oVar >= 0) workRow[oVar] = self.triO[tid];
              nextRes.pushRow(workRow);
            }
          }
        }
        curRes = nextRes;
        if (curRes.rowCount == 0) break;
      }
      res = curRes;
    }
    return res;
  }

  fn evalBgp(
    self: ptr<BgpIndex>,
    patterns: ptr<TriplePattern>,
    patternCount: i32,
    maxVars: i32
  ): ptr<BgpResult> {
    return self.bgpJoin(patterns, patternCount, maxVars);
  }

  fn evalPropertyPath(
    self: ptr<BgpIndex>,
    prop1: i32,
    op: PropertyPathOp,
    fromTerm: i32,
    prop2: i32,
    outTerms: ptr<i32>,
    maxOut: i32
  ): i32 {
    if (prop1 <= 0 || fromTerm <= 0 || maxOut <= 0) return 0;
    let outCnt: i32 = 0;
    let sc: ScratchScope = scratchScope(self.scratch);
    with (sc) {
      let maxVis: i32 = 512;
      let vis: ptr<i32> = sc.allocI32(maxVis);
      let visCnt: i32 = 0;
      let queue: ptr<i32> = sc.allocI32(maxVis);
      let qHead: i32 = 0;
      let qTail: i32 = 0;

      match (op) {
        Direct => {
          let sl: i32 = self.bySubjPred.findSlot(fromTerm, prop1);
          let tid: i32 = sl >= 0 ? self.bySubjPred.heads[sl] : -1;
          while (tid >= 0 && outCnt < maxOut) {
            if (self.triAlive[tid] != (0 as u8)) {
              outTerms[outCnt] = self.triO[tid];
              outCnt += 1;
            }
            tid = self.nextSP[tid];
          }
        },
        Inverse => {
          let sl: i32 = self.byPredObj.findSlot(prop1, fromTerm);
          let tid: i32 = sl >= 0 ? self.byPredObj.heads[sl] : -1;
          while (tid >= 0 && outCnt < maxOut) {
            if (self.triAlive[tid] != (0 as u8)) {
              outTerms[outCnt] = self.triS[tid];
              outCnt += 1;
            }
            tid = self.nextPO[tid];
          }
        },
        Star => {
          vis[visCnt] = fromTerm;
          visCnt += 1;
          outTerms[outCnt] = fromTerm;
          outCnt += 1;
          queue[qTail] = fromTerm;
          qTail += 1;
          while (qHead < qTail && outCnt < maxOut) {
            let cur: i32 = queue[qHead];
            qHead += 1;
            let sl: i32 = self.bySubjPred.findSlot(cur, prop1);
            let tid: i32 = sl >= 0 ? self.bySubjPred.heads[sl] : -1;
            while (tid >= 0 && outCnt < maxOut) {
              if (self.triAlive[tid] != (0 as u8)) {
                let nxt: i32 = self.triO[tid];
                let seen: bool = false;
                for (let k: i32 = 0; k < visCnt; k += 1) {
                  if (vis[k] == nxt) { seen = true; break; }
                }
                if (!seen && visCnt < maxVis) {
                  vis[visCnt] = nxt;
                  visCnt += 1;
                  outTerms[outCnt] = nxt;
                  outCnt += 1;
                  queue[qTail] = nxt;
                  qTail += 1;
                }
              }
              tid = self.nextSP[tid];
            }
          }
        },
        Plus => {
          vis[visCnt] = fromTerm;
          visCnt += 1;
          queue[qTail] = fromTerm;
          qTail += 1;
          while (qHead < qTail && outCnt < maxOut) {
            let cur: i32 = queue[qHead];
            qHead += 1;
            let sl: i32 = self.bySubjPred.findSlot(cur, prop1);
            let tid: i32 = sl >= 0 ? self.bySubjPred.heads[sl] : -1;
            while (tid >= 0 && outCnt < maxOut) {
              if (self.triAlive[tid] != (0 as u8)) {
                let nxt: i32 = self.triO[tid];
                let seen: bool = false;
                for (let k: i32 = 0; k < visCnt; k += 1) {
                  if (vis[k] == nxt) { seen = true; break; }
                }
                if (!seen && visCnt < maxVis) {
                  vis[visCnt] = nxt;
                  visCnt += 1;
                  outTerms[outCnt] = nxt;
                  outCnt += 1;
                  queue[qTail] = nxt;
                  qTail += 1;
                }
              }
              tid = self.nextSP[tid];
            }
          }
        },
        InversePlus => {
          vis[visCnt] = fromTerm;
          visCnt += 1;
          queue[qTail] = fromTerm;
          qTail += 1;
          while (qHead < qTail && outCnt < maxOut) {
            let cur: i32 = queue[qHead];
            qHead += 1;
            let sl: i32 = self.byPredObj.findSlot(prop1, cur);
            let tid: i32 = sl >= 0 ? self.byPredObj.heads[sl] : -1;
            while (tid >= 0 && outCnt < maxOut) {
              if (self.triAlive[tid] != (0 as u8)) {
                let nxt: i32 = self.triS[tid];
                let seen: bool = false;
                for (let k: i32 = 0; k < visCnt; k += 1) {
                  if (vis[k] == nxt) { seen = true; break; }
                }
                if (!seen && visCnt < maxVis) {
                  vis[visCnt] = nxt;
                  visCnt += 1;
                  outTerms[outCnt] = nxt;
                  outCnt += 1;
                  queue[qTail] = nxt;
                  qTail += 1;
                }
              }
              tid = self.nextPO[tid];
            }
          }
        },
        Sequence => {
          let sl1: i32 = self.bySubjPred.findSlot(fromTerm, prop1);
          let tid1: i32 = sl1 >= 0 ? self.bySubjPred.heads[sl1] : -1;
          while (tid1 >= 0 && outCnt < maxOut) {
            if (self.triAlive[tid1] != (0 as u8) && prop2 > 0) {
              let mid: i32 = self.triO[tid1];
              let sl2: i32 = self.bySubjPred.findSlot(mid, prop2);
              let tid2: i32 = sl2 >= 0 ? self.bySubjPred.heads[sl2] : -1;
              while (tid2 >= 0 && outCnt < maxOut) {
                if (self.triAlive[tid2] != (0 as u8)) {
                  outTerms[outCnt] = self.triO[tid2];
                  outCnt += 1;
                }
                tid2 = self.nextSP[tid2];
              }
            }
            tid1 = self.nextSP[tid1];
          }
        },
        Alternation => {
          let sl1: i32 = self.bySubjPred.findSlot(fromTerm, prop1);
          let tid1: i32 = sl1 >= 0 ? self.bySubjPred.heads[sl1] : -1;
          while (tid1 >= 0 && outCnt < maxOut) {
            if (self.triAlive[tid1] != (0 as u8)) {
              outTerms[outCnt] = self.triO[tid1];
              outCnt += 1;
            }
            tid1 = self.nextSP[tid1];
          }
          if (prop2 > 0) {
            let sl2: i32 = self.bySubjPred.findSlot(fromTerm, prop2);
            let tid2: i32 = sl2 >= 0 ? self.bySubjPred.heads[sl2] : -1;
            while (tid2 >= 0 && outCnt < maxOut) {
              if (self.triAlive[tid2] != (0 as u8)) {
                outTerms[outCnt] = self.triO[tid2];
                outCnt += 1;
              }
              tid2 = self.nextSP[tid2];
            }
          }
        },
      }
    }
    return outCnt;
  }

  fn emitTermTurtle(self: ptr<BgpIndex>, bPtr: usize, termId: RdfTermId, isLit: bool): void {
    let tp: usize = self.termPtr(termId);
    let tl: i32 = self.termLen(termId);
    if (tp == 0 || tl <= 0) {
      stdBufStr(bPtr, "<urn:ms:unknown>" as ptr<u8>);
      return;
    }
    if (isLit) {
      stdBufByte(bPtr, 34); // '"'
      for (let i: i32 = 0; i < tl; i += 1) {
        let ch: u8 = load<u8>(tp + (i as usize));
        if (ch == 34 || ch == 92) {
          stdBufByte(bPtr, 92);
          stdBufByte(bPtr, ch as i32);
        } else if (ch == 10) {
          stdBufStr(bPtr, "\\n" as ptr<u8>);
        } else {
          stdBufByte(bPtr, ch as i32);
        }
      }
      stdBufByte(bPtr, 34);
      return;
    }
    // Check if URI or CURIE
    let hasColon: bool = false;
    let isHttpOrUrn: bool = false;
    if (tl >= 4 && load<u8>(tp) == 117 && load<u8>(tp + 1) == 114 && load<u8>(tp + 2) == 110 && load<u8>(tp + 3) == 58) {
      isHttpOrUrn = true;
    }
    if (tl >= 7 && load<u8>(tp) == 104 && load<u8>(tp + 1) == 116 && load<u8>(tp + 2) == 116 && load<u8>(tp + 3) == 112) {
      isHttpOrUrn = true;
    }
    if (isHttpOrUrn) {
      stdBufByte(bPtr, 60);
      stdBufSlice(bPtr, tp, tl);
      stdBufByte(bPtr, 62);
      return;
    }
    for (let i: i32 = 0; i < tl; i += 1) {
      if (load<u8>(tp + (i as usize)) == 58) {
        hasColon = true;
        break;
      }
    }
    if (hasColon) {
      stdBufSlice(bPtr, tp, tl);
    } else {
      stdBufStr(bPtr, "ms:" as ptr<u8>);
      stdBufSlice(bPtr, tp, tl);
    }
  }

  fn emitTermNTriple(self: ptr<BgpIndex>, bPtr: usize, termId: RdfTermId, isLit: bool): void {
    let tp: usize = self.termPtr(termId);
    let tl: i32 = self.termLen(termId);
    if (tp == 0 || tl <= 0) {
      stdBufStr(bPtr, "<urn:ms:unknown>" as ptr<u8>);
      return;
    }
    if (isLit) {
      self.emitTermTurtle(bPtr, termId, true);
      return;
    }
    stdBufByte(bPtr, 60); // '<'
    let isFullIri: bool = (tl >= 4 && load<u8>(tp) == 117 && load<u8>(tp + 1) == 114 && load<u8>(tp + 2) == 110 && load<u8>(tp + 3) == 58) ||
                          (tl >= 7 && load<u8>(tp) == 104 && load<u8>(tp + 1) == 116 && load<u8>(tp + 2) == 116 && load<u8>(tp + 3) == 112);
    if (!isFullIri) {
      stdBufStr(bPtr, "urn:modelscript:" as ptr<u8>);
    }
    stdBufSlice(bPtr, tp, tl);
    stdBufByte(bPtr, 62); // '>'
  }

  fn exportToTurtle(self: ptr<BgpIndex>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    stdBufStr(bPtr, "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n" as ptr<u8>);
    stdBufStr(bPtr, "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n" as ptr<u8>);
    stdBufStr(bPtr, "@prefix owl: <http://www.w3.org/2002/07/owl#> .\n" as ptr<u8>);
    stdBufStr(bPtr, "@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n" as ptr<u8>);
    stdBufStr(bPtr, "@prefix bfo: <http://purl.obolibrary.org/obo/BFO_> .\n" as ptr<u8>);
    stdBufStr(bPtr, "@prefix iof: <https://spec.industrialontologies.org/ontology/core/Core/> .\n" as ptr<u8>);
    stdBufStr(bPtr, "@prefix ms: <https://modelscript.org/ontology#> .\n\n" as ptr<u8>);
    for (let i: i32 = 0; i < self.tripleCount; i += 1) {
      if (self.triAlive[i] == (0 as u8)) continue;
      self.emitTermTurtle(bPtr, self.triS[i] as RdfTermId, false);
      stdBufByte(bPtr, 32);
      self.emitTermTurtle(bPtr, self.triP[i] as RdfTermId, false);
      stdBufByte(bPtr, 32);
      self.emitTermTurtle(bPtr, self.triO[i] as RdfTermId, self.triIsLit[i] != (0 as u8));
      stdBufStr(bPtr, " .\n" as ptr<u8>);
    }
    return stdBufLen(bPtr) - startLen;
  }

  fn exportToNTriples(self: ptr<BgpIndex>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    for (let i: i32 = 0; i < self.tripleCount; i += 1) {
      if (self.triAlive[i] == (0 as u8)) continue;
      self.emitTermNTriple(bPtr, self.triS[i] as RdfTermId, false);
      stdBufByte(bPtr, 32);
      self.emitTermNTriple(bPtr, self.triP[i] as RdfTermId, false);
      stdBufByte(bPtr, 32);
      self.emitTermNTriple(bPtr, self.triO[i] as RdfTermId, self.triIsLit[i] != (0 as u8));
      stdBufStr(bPtr, " .\n" as ptr<u8>);
    }
    return stdBufLen(bPtr) - startLen;
  }

  fn exportRdf(self: ptr<BgpIndex>, buf: ptr<StdBuf>, fmt: RdfFormat): i32 {
    let n: i32 = 0;
    match (fmt) {
      Turtle => { n = self.exportToTurtle(buf); },
      NTriples => { n = self.exportToNTriples(buf); },
    }
    return n;
  }
}

// --- SWRL Rule Engine ---

export struct SwrlAtom {
  kind: SwrlAtomKind;
  builtInOp: SwrlBuiltInOp;
  predOrClass: i32;
  arg1: i32; // >0 constant RdfTermId, <0 var -(slot + 1)
  arg2: i32;
  arg3: i32;
}

export struct SwrlRule {
  bodyStart: i32;
  bodyLen: i32;
  headStart: i32;
  headLen: i32;
}

@no_gc
function swrlParseF64(p: usize, len: i32, outOk: ptr<u8>): f64 {
  outOk[0] = 0 as u8;
  if (p == 0 || len <= 0) return 0.0;
  let i: i32 = 0;
  let neg: bool = false;
  let c0: u8 = load<u8>(p);
  if (c0 == 45) { neg = true; i = 1; }
  else if (c0 == 43) { i = 1; }
  let ip: f64 = 0.0;
  let fp: f64 = 0.0;
  let fd: f64 = 1.0;
  let inF: bool = false;
  let digs: i32 = 0;
  while (i < len) {
    let ch: u8 = load<u8>(p + (i as usize));
    if (ch >= 48 && ch <= 57) {
      let d: f64 = (ch - 48) as f64;
      if (inF) { fd = fd * 10.0; fp = fp + d / fd; }
      else { ip = ip * 10.0 + d; }
      digs += 1;
    } else if (ch == 46 && !inF) {
      inF = true;
    } else {
      return 0.0;
    }
    i += 1;
  }
  if (digs == 0) return 0.0;
  outOk[0] = 1 as u8;
  let v: f64 = ip + fp;
  return neg ? -v : v;
}

@no_gc
function resolveSwrlTerm(arg: i32, row: ptr<i32>, maxVars: i32): i32 {
  if (arg < 0) {
    let sl: i32 = (-arg) - 1;
    return (sl >= 0 && sl < maxVars) ? row[sl] : 0;
  }
  return arg;
}

export struct SwrlEngine {
  bgp: ptr<BgpIndex>;
  atomsPtr: ptr<SwrlAtom>;
  atomCount: i32;
  atomCap: i32;
  rulesPtr: ptr<SwrlRule>;
  ruleCount: i32;
  ruleCap: i32;
  sameAsId: i32;
  diffFromId: i32;
  okFlags: ptr<u8>;

  fn create(bgp: ptr<BgpIndex>): ptr<SwrlEngine> {
    let e: ptr<SwrlEngine> = stdAlloc(sizeof(SwrlEngine) as i32) as ptr<SwrlEngine>;
    e.bgp = bgp;
    e.atomCap = 256;
    e.atomCount = 0;
    e.atomsPtr = stdAlloc(e.atomCap * (sizeof(SwrlAtom) as i32)) as ptr<SwrlAtom>;
    e.ruleCap = 64;
    e.ruleCount = 0;
    e.rulesPtr = stdAlloc(e.ruleCap * (sizeof(SwrlRule) as i32)) as ptr<SwrlRule>;
    e.sameAsId = bgp.intern("owl:sameAs" as usize, 10) as i32;
    e.diffFromId = bgp.intern("owl:differentFrom" as usize, 17) as i32;
    e.okFlags = stdAlloc(8) as ptr<u8>;
    return e;
  }

  fn pushAtom(self: ptr<SwrlEngine>, atom: SwrlAtom): i32 {
    if (self.atomCount >= self.atomCap) {
      let nc: i32 = self.atomCap * 2;
      let na: ptr<SwrlAtom> = stdAlloc(nc * (sizeof(SwrlAtom) as i32)) as ptr<SwrlAtom>;
      for (let i: i32 = 0; i < self.atomCount; i += 1) na[i] = self.atomsPtr[i];
      self.atomsPtr = na;
      self.atomCap = nc;
    }
    let idx: i32 = self.atomCount;
    self.atomCount = idx + 1;
    self.atomsPtr[idx] = atom;
    return idx;
  }

  fn addRule(
    self: ptr<SwrlEngine>,
    body: ptr<SwrlAtom>,
    bodyLen: i32,
    head: ptr<SwrlAtom>,
    headLen: i32
  ): i32 {
    if (self.ruleCount >= self.ruleCap) {
      let nc: i32 = self.ruleCap * 2;
      let nr: ptr<SwrlRule> = stdAlloc(nc * (sizeof(SwrlRule) as i32)) as ptr<SwrlRule>;
      for (let i: i32 = 0; i < self.ruleCount; i += 1) nr[i] = self.rulesPtr[i];
      self.rulesPtr = nr;
      self.ruleCap = nc;
    }
    let bStart: i32 = self.atomCount;
    for (let i: i32 = 0; i < bodyLen; i += 1) self.pushAtom(body[i]);
    let hStart: i32 = self.atomCount;
    for (let i: i32 = 0; i < headLen; i += 1) self.pushAtom(head[i]);

    let rid: i32 = self.ruleCount;
    self.ruleCount = rid + 1;
    self.rulesPtr[rid] = SwrlRule {
      bodyStart: bStart,
      bodyLen: bodyLen,
      headStart: hStart,
      headLen: headLen,
    };
    return rid;
  }

  fn internNum(self: ptr<SwrlEngine>, val: f64): i32 {
    let bPtr: usize = stdAlloc(sizeof(StdBuf) as i32);
    let b: StdBuf = changetype<StdBuf>(bPtr);
    b.data = stdAlloc(64) as ptr<u8>;
    b.len = 0;
    b.cap = 64;
    b.allocPtr = 0;
    // Emit integer if exact, otherwise fixed 4-decimal representation
    let rounded: i64 = (val >= 0.0 ? (val + 0.5) : (val - 0.5)) as i64;
    let diff: f64 = val - (rounded as f64);
    if (diff < 0.0) diff = -diff;
    if (diff < 1e-9) {
      stdBufI32(bPtr, rounded as i32);
    } else {
      let scaled: i64 = (val >= 0.0 ? (val * 10000.0 + 0.5) : (val * 10000.0 - 0.5)) as i64;
      if (scaled < 0) {
        stdBufByte(bPtr, 45);
        scaled = -scaled;
      }
      let ip: i64 = scaled / 10000;
      let fp: i64 = scaled % 10000;
      stdBufI32(bPtr, ip as i32);
      stdBufByte(bPtr, 46);
      if (fp < 1000) stdBufByte(bPtr, 48);
      if (fp < 100) stdBufByte(bPtr, 48);
      if (fp < 10) stdBufByte(bPtr, 48);
      stdBufI32(bPtr, fp as i32);
    }
    return self.bgp.intern(b.data as usize, b.len) as i32;
  }

  fn evalBuiltIn(self: ptr<SwrlEngine>, atom: SwrlAtom, row: ptr<i32>, maxVars: i32): bool {
    let op: SwrlBuiltInOp = atom.builtInOp;

    if (op == SwrlBuiltInOp.SwrlEqual || op == SwrlBuiltInOp.SwrlNotEqual) {
      let t1: i32 = resolveSwrlTerm(atom.arg1, row, maxVars);
      let t2: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
      if (t1 <= 0 || t2 <= 0) return false;
      return op == SwrlBuiltInOp.SwrlEqual ? (t1 == t2) : (t1 != t2);
    }

    if (op == SwrlBuiltInOp.SwrlLessThan || op == SwrlBuiltInOp.SwrlLessThanOrEqual ||
        op == SwrlBuiltInOp.SwrlGreaterThan || op == SwrlBuiltInOp.SwrlGreaterThanOrEqual) {
      let t1: i32 = resolveSwrlTerm(atom.arg1, row, maxVars);
      let t2: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
      if (t1 <= 0 || t2 <= 0) return false;
      let v1: f64 = swrlParseF64(self.bgp.termPtr(t1 as RdfTermId), self.bgp.termLen(t1 as RdfTermId), (&self.okFlags[0]) as ptr<u8>);
      let v2: f64 = swrlParseF64(self.bgp.termPtr(t2 as RdfTermId), self.bgp.termLen(t2 as RdfTermId), (&self.okFlags[1]) as ptr<u8>);
      if (self.okFlags[0] == (0 as u8) || self.okFlags[1] == (0 as u8)) return false;
      let cmp: bool = false;
      match (op) {
        SwrlLessThan => { cmp = v1 < v2; },
        SwrlLessThanOrEqual => { cmp = v1 <= v2; },
        SwrlGreaterThan => { cmp = v1 > v2; },
        SwrlGreaterThanOrEqual => { cmp = v1 >= v2; },
        _ => {},
      }
      return cmp;
    }

    if (op == SwrlBuiltInOp.SwrlStringConcat) {
      let t1: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
      let t2: i32 = resolveSwrlTerm(atom.arg3, row, maxVars);
      if (t1 <= 0 || t2 <= 0) return false;
      let p1: usize = self.bgp.termPtr(t1 as RdfTermId);
      let l1: i32 = self.bgp.termLen(t1 as RdfTermId);
      let p2: usize = self.bgp.termPtr(t2 as RdfTermId);
      let l2: i32 = self.bgp.termLen(t2 as RdfTermId);
      let catBuf: ptr<u8> = stdAlloc(l1 + l2 + 1) as ptr<u8>;
      for (let i: i32 = 0; i < l1; i += 1) catBuf[i] = load<u8>(p1 + (i as usize));
      for (let i: i32 = 0; i < l2; i += 1) catBuf[l1 + i] = load<u8>(p2 + (i as usize));
      let resTerm: i32 = self.bgp.intern(catBuf as usize, l1 + l2) as i32;
      if (atom.arg1 < 0) {
        let outSlot: i32 = (-atom.arg1) - 1;
        if (outSlot < 0 || outSlot >= maxVars) return false;
        if (row[outSlot] > 0) return row[outSlot] == resTerm;
        row[outSlot] = resTerm;
        return true;
      }
      return atom.arg1 == resTerm;
    }

    // Arithmetic built-ins: arg1 = out, arg2 = a, arg3 = b
    let tA: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
    let tB: i32 = resolveSwrlTerm(atom.arg3, row, maxVars);
    if (tA <= 0 || tB <= 0) return false;
    let a: f64 = swrlParseF64(self.bgp.termPtr(tA as RdfTermId), self.bgp.termLen(tA as RdfTermId), (&self.okFlags[0]) as ptr<u8>);
    let b: f64 = swrlParseF64(self.bgp.termPtr(tB as RdfTermId), self.bgp.termLen(tB as RdfTermId), (&self.okFlags[1]) as ptr<u8>);
    if (self.okFlags[0] == (0 as u8) || self.okFlags[1] == (0 as u8)) return false;

    let outVal: f64 = 0.0;
    match (op) {
      SwrlAdd => { outVal = a + b; },
      SwrlSubtract => { outVal = a - b; },
      SwrlMultiply => { outVal = a * b; },
      SwrlDivide => {
        if (b == 0.0) return false;
        outVal = a / b;
      },
      _ => { return false; },
    }
    let outTerm: i32 = self.internNum(outVal);
    if (atom.arg1 < 0) {
      let outSlot: i32 = (-atom.arg1) - 1;
      if (outSlot < 0 || outSlot >= maxVars) return false;
      if (row[outSlot] > 0) return row[outSlot] == outTerm;
      row[outSlot] = outTerm;
      return true;
    }
    return atom.arg1 == outTerm;
  }

  fn evalFixpoint(self: ptr<SwrlEngine>, maxPasses: i32, maxVars: i32): i32 {
    let totalAdded: i32 = 0;
    let passes: i32 = 0;
    let nv: i32 = maxVars > 1 ? maxVars : 8;
    let sc: ScratchScope = scratchScope(self.bgp.scratch);
    with (sc) {
      let patBuf: ptr<TriplePattern> = sc.allocBytes(32 * (sizeof(TriplePattern) as i32)) as ptr<TriplePattern>;
      let filterBuf: ptr<SwrlAtom> = sc.allocBytes(32 * (sizeof(SwrlAtom) as i32)) as ptr<SwrlAtom>;
      let workRow: ptr<i32> = sc.allocI32(nv);

      while (passes < maxPasses) {
        let passAdded: i32 = 0;
        passes += 1;

        for (let ri: i32 = 0; ri < self.ruleCount; ri += 1) {
          let r: SwrlRule = self.rulesPtr[ri];
          let pCnt: i32 = 0;
          let fCnt: i32 = 0;
          for (let bi: i32 = 0; bi < r.bodyLen; bi += 1) {
            let a: SwrlAtom = self.atomsPtr[r.bodyStart + bi];
            if (a.kind == SwrlAtomKind.ClassAtom && pCnt < 32) {
              patBuf[pCnt] = TriplePattern { s: a.arg1, p: self.bgp.rdfTypeId as i32, o: a.predOrClass };
              pCnt += 1;
            } else if ((a.kind == SwrlAtomKind.IndividualPropertyAtom || a.kind == SwrlAtomKind.DataPropertyAtom) && pCnt < 32) {
              patBuf[pCnt] = TriplePattern { s: a.arg1, p: a.predOrClass, o: a.arg2 };
              pCnt += 1;
            } else if (fCnt < 32) {
              filterBuf[fCnt] = a;
              fCnt += 1;
            }
          }

          let res: ptr<BgpResult> = pCnt > 0 ? self.bgp.bgpJoin(patBuf, pCnt, nv) : BgpResult.create(nv, 4);
          if (pCnt == 0) {
            for (let k: i32 = 0; k < nv; k += 1) workRow[k] = 0;
            res.pushRow(workRow);
          }

          for (let rowIdx: i32 = 0; rowIdx < res.rowCount; rowIdx += 1) {
            let off: i32 = rowIdx * res.stride;
            for (let k: i32 = 0; k < nv; k += 1) workRow[k] = res.bindings[off + k];

            let passFilters: bool = true;
            for (let fi: i32 = 0; fi < fCnt; fi += 1) {
              let fa: SwrlAtom = filterBuf[fi];
              if (fa.kind == SwrlAtomKind.BuiltInAtom) {
                if (!self.evalBuiltIn(fa, workRow, nv)) {
                  passFilters = false;
                  break;
                }
              } else if (fa.kind == SwrlAtomKind.SameIndividualAtom) {
                let t1: i32 = fa.arg1 < 0 ? workRow[(-fa.arg1) - 1] : fa.arg1;
                let t2: i32 = fa.arg2 < 0 ? workRow[(-fa.arg2) - 1] : fa.arg2;
                if (t1 != t2 && !self.bgp.hasFact(t1, self.sameAsId, t2)) {
                  passFilters = false;
                  break;
                }
              } else if (fa.kind == SwrlAtomKind.DifferentIndividualsAtom) {
                let t1: i32 = fa.arg1 < 0 ? workRow[(-fa.arg1) - 1] : fa.arg1;
                let t2: i32 = fa.arg2 < 0 ? workRow[(-fa.arg2) - 1] : fa.arg2;
                if (t1 == t2 && !self.bgp.hasFact(t1, self.diffFromId, t2)) {
                  passFilters = false;
                  break;
                }
              }
            }
            if (!passFilters) continue;

            for (let hi: i32 = 0; hi < r.headLen; hi += 1) {
              let ha: SwrlAtom = self.atomsPtr[r.headStart + hi];
              if (ha.kind == SwrlAtomKind.ClassAtom) {
                let s: i32 = ha.arg1 < 0 ? workRow[(-ha.arg1) - 1] : ha.arg1;
                if (self.bgp.addFact(s, self.bgp.rdfTypeId as i32, ha.predOrClass, false)) passAdded += 1;
              } else if (ha.kind == SwrlAtomKind.IndividualPropertyAtom) {
                let s: i32 = ha.arg1 < 0 ? workRow[(-ha.arg1) - 1] : ha.arg1;
                let o: i32 = ha.arg2 < 0 ? workRow[(-ha.arg2) - 1] : ha.arg2;
                if (self.bgp.addFact(s, ha.predOrClass, o, false)) passAdded += 1;
              } else if (ha.kind == SwrlAtomKind.DataPropertyAtom) {
                let s: i32 = ha.arg1 < 0 ? workRow[(-ha.arg1) - 1] : ha.arg1;
                let o: i32 = ha.arg2 < 0 ? workRow[(-ha.arg2) - 1] : ha.arg2;
                if (self.bgp.addFact(s, ha.predOrClass, o, true)) passAdded += 1;
              } else if (ha.kind == SwrlAtomKind.SameIndividualAtom) {
                let s: i32 = ha.arg1 < 0 ? workRow[(-ha.arg1) - 1] : ha.arg1;
                let o: i32 = ha.arg2 < 0 ? workRow[(-ha.arg2) - 1] : ha.arg2;
                if (self.bgp.addFact(s, self.sameAsId, o, false)) passAdded += 1;
              }
            }
          }
        }
        totalAdded += passAdded;
        if (passAdded == 0) break;
      }
    }
    return totalAdded;
  }
}
