// SPDX-License-Identifier: AGPL-3.0-or-later
// 6-Way Covering Triple Index, Cost-Based SPARQL BGP Join Engine,
// SPARQL 1.1 Property Paths, SWRL Rule Evaluator, and Turtle/N-Triples RDF Export.
// Ported from packages/ontology/src/{bgp-engine,rdf_export,swrl-engine}.ts.

import { knAlloc, knLoadU8, knStoreU8, knLoadI32, knStoreI32, knLoadI64, knStoreI64, knLoadF64, knStoreF64, knCopy } from "./support";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "./support";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufSlice, stdBufStr } from "./support";
import {
  StringInterner,
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "./support";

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

export class TriplePattern {
  s: i32; // >0 = concrete RdfTermId, <0 = variable -(slot + 1)
  p: i32;
  o: i32;
}

export class BgpResult {
  varCount: i32;
  rowCount: i32;
  rowCap: i32;
  stride: i32;
  bindings: i32*;

  static create(varCount: i32, initRows: i32): BgpResult {
    unsafe {
    let st: i32 = varCount if varCount > 1 else 1;
    let rc: i32 = initRows if initRows > 16 else 32;
    let r: BgpResult = new BgpResult();
    r.varCount = varCount;
    r.rowCount = 0;
    r.rowCap = rc;
    r.stride = st;
    r.bindings = knAlloc(rc * st * 4) as i32*;
    return r;
      }
  }

  pushRow(rowPtr: i32*): void {
    unsafe {
    if (this.rowCount >= this.rowCap) {
      let nc: i32 = this.rowCap * 2;
      let nb: i32* = knAlloc(nc * this.stride * 4) as i32*;
      let total: i32 = this.rowCount * this.stride;
      for (let i: i32 = 0; i < total; i += 1) nb[i] = this.bindings[i];
      this.bindings = nb;
      this.rowCap = nc;
    }
    let off: i32 = this.rowCount * this.stride;
    for (let i: i32 = 0; i < this.stride; i += 1) {
      this.bindings[off + i] = rowPtr[i];
    }
    this.rowCount += 1;
      }
  }

  count(): i32 {
    return this.rowCount;
  }

  getBinding(row: i32, varSlot: i32): RdfTermId {
    unsafe {
    if (row < 0 || row >= this.rowCount || varSlot < 0 || varSlot >= this.stride) return 0 as RdfTermId;
    return this.bindings[row * this.stride + varSlot] as RdfTermId;
      }
  }
}

export function bgpVar(slot: i32): i32 {
  return -(slot + 1);
}

function hash1(a: i32): i32 {
  let h: i32 = a * 73856093;
  return h & 0x7fffffff;
}

function hash2(a: i32, b: i32): i32 {
  let h: i32 = (a * 73856093) ^ (b * 19349663);
  return h & 0x7fffffff;
}

function hash3(a: i32, b: i32, c: i32): i32 {
  let h: i32 = (a * 73856093) ^ (b * 19349663) ^ (c * 83492791);
  return h & 0x7fffffff;
}

function nextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) {
    p = p * 2;
  }
  return p;
}

// Open-addressed (k1, k2) -> (headTripleIdx, liveCount) map for the 6 covering indices
class BucketMap {
  cap: i32;
  count: i32;
  k1: i32*;
  k2: i32*;
  heads: i32*;
  counts: i32*;

  static create(initCap: i32): BucketMap {
    unsafe {
    let c: i32 = nextPow2(initCap);
    let m: BucketMap = new BucketMap();
    m.cap = c;
    m.count = 0;
    m.k1 = knAlloc(c * 4) as i32*;
    m.k2 = knAlloc(c * 4) as i32*;
    m.heads = knAlloc(c * 4) as i32*;
    m.counts = knAlloc(c * 4) as i32*;
    for (let i: i32 = 0; i < c; i += 1) {
      m.k1[i] = 0;
      m.k2[i] = 0;
      m.heads[i] = -1;
      m.counts[i] = 0;
    }
    return m;
      }
  }

  clear(): void {
    unsafe {
    this.count = 0;
    for (let i: i32 = 0; i < this.cap; i += 1) {
      this.k1[i] = 0;
      this.k2[i] = 0;
      this.heads[i] = -1;
      this.counts[i] = 0;
    }
      }
  }

  rehash(newCap: i32): void {
    unsafe {
    let nk1: i32* = knAlloc(newCap * 4) as i32*;
    let nk2: i32* = knAlloc(newCap * 4) as i32*;
    let nh: i32* = knAlloc(newCap * 4) as i32*;
    let nc: i32* = knAlloc(newCap * 4) as i32*;
    for (let i: i32 = 0; i < newCap; i += 1) {
      nk1[i] = 0;
      nk2[i] = 0;
      nh[i] = -1;
      nc[i] = 0;
    }
    let mask: i32 = newCap - 1;
    for (let i: i32 = 0; i < this.cap; i += 1) {
      if (this.k1[i] != 0) {
        let slot: i32 = hash2(this.k1[i], this.k2[i]) & mask;
        while (nk1[slot] != 0) slot = (slot + 1) & mask;
        nk1[slot] = this.k1[i];
        nk2[slot] = this.k2[i];
        nh[slot] = this.heads[i];
        nc[slot] = this.counts[i];
      }
    }
    this.k1 = nk1;
    this.k2 = nk2;
    this.heads = nh;
    this.counts = nc;
    this.cap = newCap;
      }
  }

  findSlot(a: i32, b: i32): i32 {
    unsafe {
    let mask: i32 = this.cap - 1;
    let slot: i32 = hash2(a, b) & mask;
    let guard: i32 = 0;
    while (guard < this.cap) {
      if (this.k1[slot] == 0) return -1;
      if (this.k1[slot] == a && this.k2[slot] == b) return slot;
      slot = (slot + 1) & mask;
      guard += 1;
    }
    return -1;
      }
  }

  insertHead(a: i32, b: i32, tripleIdx: i32, nextArr: i32*): void {
    unsafe {
    if ((this.count + 1) * 10 >= this.cap * 7) {
      this.rehash(this.cap * 2);
    }
    let mask: i32 = this.cap - 1;
    let slot: i32 = hash2(a, b) & mask;
    while (this.k1[slot] != 0 && !(this.k1[slot] == a && this.k2[slot] == b)) {
      slot = (slot + 1) & mask;
    }
    if (this.k1[slot] == 0) {
      this.k1[slot] = a;
      this.k2[slot] = b;
      this.heads[slot] = -1;
      this.counts[slot] = 0;
      this.count += 1;
    }
    nextArr[tripleIdx] = this.heads[slot];
    this.heads[slot] = tripleIdx;
    this.counts[slot] = this.counts[slot] + 1;
      }
  }
}

export class BgpIndex {
  interner: StringInterner;
  scratch: ScratchPool;

  // SoA triples
  tripleCount: i32;
  tripleCap: i32;
  liveCount: i32;
  triS: i32*;
  triP: i32*;
  triO: i32*;
  triAlive: u8*;
  triIsLit: u8*;

  // Exact SPO hash table: 0 = empty, -1 = tombstone, >0 = tripleIdx + 1
  exactBuckets: i32*;
  exactCap: i32;

  // 6 covering indices (linked-list next arrays + BucketMaps)
  nextSP: i32*;
  nextPO: i32*;
  nextSO: i32*;
  nextP: i32*;
  nextS: i32*;
  nextO: i32*;

  bySubjPred: BucketMap;
  byPredObj: BucketMap;
  bySubjObj: BucketMap;
  byPred: BucketMap;
  bySubj: BucketMap;
  byObj: BucketMap;

  rdfTypeId: RdfTermId;
  rdfsSubClassId: RdfTermId;

  static create(initCap: i32): BgpIndex {
    unsafe {
    let tc: i32 = initCap if initCap > 32 else 256;
    let ec: i32 = nextPow2(tc * 2);
    let idx: BgpIndex = new BgpIndex();
    idx.interner = stringInternerNew(256, 8192) as StringInterner;
    idx.scratch = scratchPoolNew(16384);

    idx.tripleCount = 0;
    idx.tripleCap = tc;
    idx.liveCount = 0;
    idx.triS = knAlloc(tc * 4) as i32*;
    idx.triP = knAlloc(tc * 4) as i32*;
    idx.triO = knAlloc(tc * 4) as i32*;
    idx.triAlive = knAlloc(tc) as u8*;
    idx.triIsLit = knAlloc(tc) as u8*;

    idx.exactCap = ec;
    idx.exactBuckets = knAlloc(ec * 4) as i32*;
    for (let i: i32 = 0; i < ec; i += 1) idx.exactBuckets[i] = 0;

    idx.nextSP = knAlloc(tc * 4) as i32*;
    idx.nextPO = knAlloc(tc * 4) as i32*;
    idx.nextSO = knAlloc(tc * 4) as i32*;
    idx.nextP = knAlloc(tc * 4) as i32*;
    idx.nextS = knAlloc(tc * 4) as i32*;
    idx.nextO = knAlloc(tc * 4) as i32*;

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
  }

  intern(p: usize, len: i32): RdfTermId {
    unsafe {
    let raw: i32 = stringInternerIntern(this.interner, p, len);
    return (raw + 1 if raw >= 0 else 0) as RdfTermId;
      }
  }

  termPtr(id: RdfTermId): usize {
    unsafe {
    let raw: i32 = (id as i32) - 1;
    if (raw < 0) return 0;
    return stringInternerPtr(this.interner, raw);
      }
  }

  termLen(id: RdfTermId): i32 {
    unsafe {
    let raw: i32 = (id as i32) - 1;
    if (raw < 0) return 0;
    return stringInternerLen(this.interner, raw);
      }
  }

  rehashExact(newCap: i32): void {
    unsafe {
    let nb: i32* = knAlloc(newCap * 4) as i32*;
    for (let i: i32 = 0; i < newCap; i += 1) nb[i] = 0;
    let mask: i32 = newCap - 1;
    for (let t: i32 = 0; t < this.tripleCount; t += 1) {
      if (this.triAlive[t] == (0u8)) continue;
      let slot: i32 = hash3(this.triS[t], this.triP[t], this.triO[t]) & mask;
      while (nb[slot] != 0) slot = (slot + 1) & mask;
      nb[slot] = t + 1;
    }
    this.exactBuckets = nb;
    this.exactCap = newCap;
      }
  }

  ensureTripleCap(): void {
    unsafe {
    if (this.tripleCount < this.tripleCap) return;
    let nc: i32 = this.tripleCap * 2;
    let nS: i32* = knAlloc(nc * 4) as i32*;
    let nP: i32* = knAlloc(nc * 4) as i32*;
    let nO: i32* = knAlloc(nc * 4) as i32*;
    let nA: u8* = knAlloc(nc) as u8*;
    let nL: u8* = knAlloc(nc) as u8*;
    let nSP: i32* = knAlloc(nc * 4) as i32*;
    let nPO: i32* = knAlloc(nc * 4) as i32*;
    let nSO: i32* = knAlloc(nc * 4) as i32*;
    let np: i32* = knAlloc(nc * 4) as i32*;
    let ns: i32* = knAlloc(nc * 4) as i32*;
    let no: i32* = knAlloc(nc * 4) as i32*;
    for (let i: i32 = 0; i < this.tripleCount; i += 1) {
      nS[i] = this.triS[i];
      nP[i] = this.triP[i];
      nO[i] = this.triO[i];
      nA[i] = this.triAlive[i];
      nL[i] = this.triIsLit[i];
      nSP[i] = this.nextSP[i];
      nPO[i] = this.nextPO[i];
      nSO[i] = this.nextSO[i];
      np[i] = this.nextP[i];
      ns[i] = this.nextS[i];
      no[i] = this.nextO[i];
    }
    this.triS = nS;
    this.triP = nP;
    this.triO = nO;
    this.triAlive = nA;
    this.triIsLit = nL;
    this.nextSP = nSP;
    this.nextPO = nPO;
    this.nextSO = nSO;
    this.nextP = np;
    this.nextS = ns;
    this.nextO = no;
    this.tripleCap = nc;
      }
  }

  findExactSlot(s: i32, p: i32, o: i32): i32 {
    unsafe {
    let mask: i32 = this.exactCap - 1;
    let slot: i32 = hash3(s, p, o) & mask;
    let guard: i32 = 0;
    while (guard < this.exactCap) {
      let entry: i32 = this.exactBuckets[slot];
      if (entry == 0) return -1;
      if (entry > 0) {
        let tid: i32 = entry - 1;
        if (this.triAlive[tid] != (0u8) && this.triS[tid] == s && this.triP[tid] == p && this.triO[tid] == o) {
          return slot;
        }
      }
      slot = (slot + 1) & mask;
      guard += 1;
    }
    return -1;
      }
  }

  hasFact(s: i32, p: i32, o: i32): bool {
    return this.findExactSlot(s, p, o) >= 0;
  }

  addFact(s: i32, p: i32, o: i32, isLiteral: bool): bool {
    unsafe {
    if (s <= 0 || p <= 0 || o <= 0) return false;
    if (this.findExactSlot(s, p, o) >= 0) return false;
    this.ensureTripleCap();
    if ((this.tripleCount + 1) * 10 >= this.exactCap * 7) {
      this.rehashExact(this.exactCap * 2);
    }

    let tid: i32 = this.tripleCount;
    this.tripleCount = tid + 1;
    this.liveCount += 1;
    this.triS[tid] = s;
    this.triP[tid] = p;
    this.triO[tid] = o;
    this.triAlive[tid] = 1u8;
    this.triIsLit[tid] = (1 if isLiteral else 0) as u8;

    let mask: i32 = this.exactCap - 1;
    let slot: i32 = hash3(s, p, o) & mask;
    while (this.exactBuckets[slot] > 0) slot = (slot + 1) & mask;
    this.exactBuckets[slot] = tid + 1;

    this.bySubjPred.insertHead(s, p, tid, this.nextSP);
    this.byPredObj.insertHead(p, o, tid, this.nextPO);
    this.bySubjObj.insertHead(s, o, tid, this.nextSO);
    this.byPred.insertHead(p, 0, tid, this.nextP);
    this.bySubj.insertHead(s, 0, tid, this.nextS);
    this.byObj.insertHead(o, 0, tid, this.nextO);
    return true;
      }
  }

  addTriple(s: i32, p: i32, o: i32): bool {
    return this.addFact(s, p, o, false);
  }

  removeFact(s: i32, p: i32, o: i32): bool {
    unsafe {
    let slot: i32 = this.findExactSlot(s, p, o);
    if (slot < 0) return false;
    let tid: i32 = this.exactBuckets[slot] - 1;
    this.exactBuckets[slot] = -1;
    this.triAlive[tid] = 0u8;
    this.liveCount -= 1;

    let spSlot: i32 = this.bySubjPred.findSlot(s, p);
    if (spSlot >= 0 && this.bySubjPred.counts[spSlot] > 0) this.bySubjPred.counts[spSlot] -= 1;
    let poSlot: i32 = this.byPredObj.findSlot(p, o);
    if (poSlot >= 0 && this.byPredObj.counts[poSlot] > 0) this.byPredObj.counts[poSlot] -= 1;
    let soSlot: i32 = this.bySubjObj.findSlot(s, o);
    if (soSlot >= 0 && this.bySubjObj.counts[soSlot] > 0) this.bySubjObj.counts[soSlot] -= 1;
    let pSlot: i32 = this.byPred.findSlot(p, 0);
    if (pSlot >= 0 && this.byPred.counts[pSlot] > 0) this.byPred.counts[pSlot] -= 1;
    let sSlot: i32 = this.bySubj.findSlot(s, 0);
    if (sSlot >= 0 && this.bySubj.counts[sSlot] > 0) this.bySubj.counts[sSlot] -= 1;
    let oSlot: i32 = this.byObj.findSlot(o, 0);
    if (oSlot >= 0 && this.byObj.counts[oSlot] > 0) this.byObj.counts[oSlot] -= 1;

    if (this.tripleCount > 2048 && (this.tripleCount - this.liveCount) * 4 > this.tripleCount) {
      this.compact();
    }
    return true;
      }
  }

  compact(): i32 {
    unsafe {
    let dead: i32 = this.tripleCount - this.liveCount;
    if (dead <= 0) return 0;
    this.bySubjPred.clear();
    this.byPredObj.clear();
    this.bySubjObj.clear();
    this.byPred.clear();
    this.bySubj.clear();
    this.byObj.clear();

    let w: i32 = 0;
    for (let r: i32 = 0; r < this.tripleCount; r += 1) {
      if (this.triAlive[r] == (0u8)) continue;
      let s: i32 = this.triS[r];
      let p: i32 = this.triP[r];
      let o: i32 = this.triO[r];
      this.triS[w] = s;
      this.triP[w] = p;
      this.triO[w] = o;
      this.triAlive[w] = 1u8;
      this.triIsLit[w] = this.triIsLit[r];
      this.bySubjPred.insertHead(s, p, w, this.nextSP);
      this.byPredObj.insertHead(p, o, w, this.nextPO);
      this.bySubjObj.insertHead(s, o, w, this.nextSO);
      this.byPred.insertHead(p, 0, w, this.nextP);
      this.bySubj.insertHead(s, 0, w, this.nextS);
      this.byObj.insertHead(o, 0, w, this.nextO);
      w += 1;
    }
    this.tripleCount = w;
    this.liveCount = w;
    this.rehashExact(this.exactCap);
    return dead;
      }
  }

  estimateCardinality(s: i32, p: i32, o: i32): i32 {
    unsafe {
    if (s > 0 && p > 0 && o > 0) return 1 if this.hasFact(s, p, o) else 0;
    if (s > 0 && p > 0) {
      let sl: i32 = this.bySubjPred.findSlot(s, p);
      return this.bySubjPred.counts[sl] if sl >= 0 else 0;
    }
    if (p > 0 && o > 0) {
      let sl: i32 = this.byPredObj.findSlot(p, o);
      return this.byPredObj.counts[sl] if sl >= 0 else 0;
    }
    if (s > 0 && o > 0) {
      let sl: i32 = this.bySubjObj.findSlot(s, o);
      return this.bySubjObj.counts[sl] if sl >= 0 else 0;
    }
    if (p > 0) {
      let sl: i32 = this.byPred.findSlot(p, 0);
      return this.byPred.counts[sl] if sl >= 0 else 0;
    }
    if (s > 0) {
      let sl: i32 = this.bySubj.findSlot(s, 0);
      return this.bySubj.counts[sl] if sl >= 0 else 0;
    }
    if (o > 0) {
      let sl: i32 = this.byObj.findSlot(o, 0);
      return this.byObj.counts[sl] if sl >= 0 else 0;
    }
    return this.liveCount;
      }
  }

  bgpJoin(
    patterns: TriplePattern,
    patternCount: i32,
    maxVars: i32
  ): BgpResult {
    unsafe {
    let nv: i32 = maxVars if maxVars > 1 else 1;
    let res: BgpResult = BgpResult.create(nv, 32);
    if (patternCount <= 0 || (patterns as usize) == 0) return res;

    let sc: ScratchScope = scratchScope(this.scratch);
    
      // 1. Selectivity-guided pattern reordering
      let used: u8* = sc.allocU8(patternCount);
      let order: i32* = sc.allocI32(patternCount);
      let boundVars: u8* = sc.allocU8(nv + 1);
      for (let i: i32 = 0; i < patternCount; i += 1) used[i] = 0u8;
      for (let i: i32 = 0; i <= nv; i += 1) boundVars[i] = 0u8;

      for (let step: i32 = 0; step < patternCount; step += 1) {
        let bestIdx: i32 = -1;
        let bestScore: f64 = -1.0;
        for (let i: i32 = 0; i < patternCount; i += 1) {
          if (used[i] != (0u8)) continue;
          let pat: TriplePattern = patterns[i];
          let sConst: bool = pat.s > 0;
          let pConst: bool = pat.p > 0;
          let oConst: bool = pat.o > 0;
          let sVar: i32 = ((-pat.s) - 1) if pat.s < 0 else -1;
          let pVar: i32 = ((-pat.p) - 1) if pat.p < 0 else -1;
          let oVar: i32 = ((-pat.o) - 1) if pat.o < 0 else -1;
          let sBound: bool = sConst || (sVar >= 0 && sVar < nv && boundVars[sVar] != (0u8));
          let pBound: bool = pConst || (pVar >= 0 && pVar < nv && boundVars[pVar] != (0u8));
          let oBound: bool = oConst || (oVar >= 0 && oVar < nv && boundVars[oVar] != (0u8));

          let score: f64 = 0.0;
          if (sBound && pBound && oBound) {
            score = 10000.0;
          } else if (sBound && pBound) {
            let card: i32 = this.estimateCardinality(pat.s, pat.p, 0) if (sConst && pConst) else (this.estimateCardinality(0, pat.p, 0) if pConst else 100);
            score = 5000.0 + 1000.0 / ((card + 1) as f64);
          } else if (pBound && oBound) {
            let card: i32 = this.estimateCardinality(0, pat.p, pat.o) if (pConst && oConst) else (this.estimateCardinality(0, pat.p, 0) if pConst else 100);
            score = 5000.0 + 1000.0 / ((card + 1) as f64);
          } else if (sBound && oBound) {
            let card: i32 = this.estimateCardinality(pat.s, 0, pat.o) if (sConst && oConst) else 100;
            score = 4000.0 + 1000.0 / ((card + 1) as f64);
          } else if (pBound) {
            let card: i32 = this.estimateCardinality(0, pat.p, 0) if pConst else 500;
            score = 2000.0 + 1000.0 / ((card + 1) as f64);
          } else if (sBound) {
            let card: i32 = this.estimateCardinality(pat.s, 0, 0) if sConst else 500;
            score = 1500.0 + 1000.0 / ((card + 1) as f64);
          } else if (oBound) {
            let card: i32 = this.estimateCardinality(0, 0, pat.o) if oConst else 500;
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
        used[bestIdx] = 1u8;
        order[step] = bestIdx;
        let sel: TriplePattern = patterns[bestIdx];
        if (sel.s < 0) { let vs: i32 = (-sel.s) - 1; if (vs >= 0 && vs < nv) boundVars[vs] = 1u8; }
        if (sel.p < 0) { let vp: i32 = (-sel.p) - 1; if (vp >= 0 && vp < nv) boundVars[vp] = 1u8; }
        if (sel.o < 0) { let vo: i32 = (-sel.o) - 1; if (vo >= 0 && vo < nv) boundVars[vo] = 1u8; }
      }

      // 2. Multi-way covering index join using ping-pong binding tables
      let curRes: BgpResult = BgpResult.create(nv, 32);
      let initRow: i32* = sc.allocI32(nv);
      for (let i: i32 = 0; i < nv; i += 1) initRow[i] = 0;
      curRes.pushRow(initRow);

      let workRow: i32* = sc.allocI32(nv);
      for (let step: i32 = 0; step < patternCount; step += 1) {
        let pat: TriplePattern = patterns[order[step]];
        let sVar: i32 = ((-pat.s) - 1) if pat.s < 0 else -1;
        let pVar: i32 = ((-pat.p) - 1) if pat.p < 0 else -1;
        let oVar: i32 = ((-pat.o) - 1) if pat.o < 0 else -1;
        let nextRes: BgpResult = BgpResult.create(nv, curRes.rowCount if curRes.rowCount > 16 else 32);

        for (let bIdx: i32 = 0; bIdx < curRes.rowCount; bIdx += 1) {
          let rowOff: i32 = bIdx * curRes.stride;
          for (let k: i32 = 0; k < nv; k += 1) workRow[k] = curRes.bindings[rowOff + k];

          let sVal: i32 = workRow[sVar] if sVar >= 0 else pat.s;
          let pVal: i32 = workRow[pVar] if pVar >= 0 else pat.p;
          let oVal: i32 = workRow[oVar] if oVar >= 0 else pat.o;

          if (sVal > 0 && pVal > 0 && oVal > 0) {
            if (this.hasFact(sVal, pVal, oVal)) {
              nextRes.pushRow(workRow);
            }
          } else if (sVal > 0 && pVal > 0) {
            let sl: i32 = this.bySubjPred.findSlot(sVal, pVal);
            let tid: i32 = this.bySubjPred.heads[sl] if sl >= 0 else -1;
            while (tid >= 0) {
              if (this.triAlive[tid] != (0u8)) {
                workRow[oVar] = this.triO[tid];
                nextRes.pushRow(workRow);
              }
              tid = this.nextSP[tid];
            }
          } else if (pVal > 0 && oVal > 0) {
            let sl: i32 = this.byPredObj.findSlot(pVal, oVal);
            let tid: i32 = this.byPredObj.heads[sl] if sl >= 0 else -1;
            while (tid >= 0) {
              if (this.triAlive[tid] != (0u8)) {
                workRow[sVar] = this.triS[tid];
                nextRes.pushRow(workRow);
              }
              tid = this.nextPO[tid];
            }
          } else if (sVal > 0 && oVal > 0) {
            let sl: i32 = this.bySubjObj.findSlot(sVal, oVal);
            let tid: i32 = this.bySubjObj.heads[sl] if sl >= 0 else -1;
            while (tid >= 0) {
              if (this.triAlive[tid] != (0u8)) {
                workRow[pVar] = this.triP[tid];
                nextRes.pushRow(workRow);
              }
              tid = this.nextSO[tid];
            }
          } else if (pVal > 0) {
            let sl: i32 = this.byPred.findSlot(pVal, 0);
            let tid: i32 = this.byPred.heads[sl] if sl >= 0 else -1;
            let sameSO: bool = sVar >= 0 && sVar == oVar;
            while (tid >= 0) {
              if (this.triAlive[tid] != (0u8)) {
                if (!sameSO || this.triS[tid] == this.triO[tid]) {
                  if (sVar >= 0) workRow[sVar] = this.triS[tid];
                  if (oVar >= 0) workRow[oVar] = this.triO[tid];
                  nextRes.pushRow(workRow);
                }
              }
              tid = this.nextP[tid];
            }
          } else if (sVal > 0) {
            let sl: i32 = this.bySubj.findSlot(sVal, 0);
            let tid: i32 = this.bySubj.heads[sl] if sl >= 0 else -1;
            let samePO: bool = pVar >= 0 && pVar == oVar;
            while (tid >= 0) {
              if (this.triAlive[tid] != (0u8)) {
                if (!samePO || this.triP[tid] == this.triO[tid]) {
                  if (pVar >= 0) workRow[pVar] = this.triP[tid];
                  if (oVar >= 0) workRow[oVar] = this.triO[tid];
                  nextRes.pushRow(workRow);
                }
              }
              tid = this.nextS[tid];
            }
          } else if (oVal > 0) {
            let sl: i32 = this.byObj.findSlot(oVal, 0);
            let tid: i32 = this.byObj.heads[sl] if sl >= 0 else -1;
            let sameSP: bool = sVar >= 0 && sVar == pVar;
            while (tid >= 0) {
              if (this.triAlive[tid] != (0u8)) {
                if (!sameSP || this.triS[tid] == this.triP[tid]) {
                  if (sVar >= 0) workRow[sVar] = this.triS[tid];
                  if (pVar >= 0) workRow[pVar] = this.triP[tid];
                  nextRes.pushRow(workRow);
                }
              }
              tid = this.nextO[tid];
            }
          } else {
            for (let tid: i32 = 0; tid < this.tripleCount; tid += 1) {
              if (this.triAlive[tid] == (0u8)) continue;
              if (sVar == pVar && this.triS[tid] != this.triP[tid]) continue;
              if (sVar == oVar && this.triS[tid] != this.triO[tid]) continue;
              if (pVar == oVar && this.triP[tid] != this.triO[tid]) continue;
              if (sVar >= 0) workRow[sVar] = this.triS[tid];
              if (pVar >= 0) workRow[pVar] = this.triP[tid];
              if (oVar >= 0) workRow[oVar] = this.triO[tid];
              nextRes.pushRow(workRow);
            }
          }
        }
        curRes = nextRes;
        if (curRes.rowCount == 0) break;
      }
      res = curRes;
    
    sc.exit();
    return res;
      }
  }

  evalBgp(
    patterns: TriplePattern,
    patternCount: i32,
    maxVars: i32
  ): BgpResult {
    return this.bgpJoin(patterns, patternCount, maxVars);
  }

  evalPropertyPath(
    prop1: i32,
    op: PropertyPathOp,
    fromTerm: i32,
    prop2: i32,
    outTerms: i32*,
    maxOut: i32
  ): i32 {
    unsafe {
    if (prop1 <= 0 || fromTerm <= 0 || maxOut <= 0) return 0;
    let outCnt: i32 = 0;
    let sc: ScratchScope = scratchScope(this.scratch);
    
      let maxVis: i32 = 512;
      let vis: i32* = sc.allocI32(maxVis);
      let visCnt: i32 = 0;
      let queue: i32* = sc.allocI32(maxVis);
      let qHead: i32 = 0;
      let qTail: i32 = 0;

      if (op == PropertyPathOp.Direct) {
          let sl: i32 = this.bySubjPred.findSlot(fromTerm, prop1);
          let tid: i32 = this.bySubjPred.heads[sl] if sl >= 0 else -1;
          while (tid >= 0 && outCnt < maxOut) {
            if (this.triAlive[tid] != (0u8)) {
              outTerms[outCnt] = this.triO[tid];
              outCnt += 1;
            }
            tid = this.nextSP[tid];
          }
        } else if (op == PropertyPathOp.Inverse) {
          let sl: i32 = this.byPredObj.findSlot(prop1, fromTerm);
          let tid: i32 = this.byPredObj.heads[sl] if sl >= 0 else -1;
          while (tid >= 0 && outCnt < maxOut) {
            if (this.triAlive[tid] != (0u8)) {
              outTerms[outCnt] = this.triS[tid];
              outCnt += 1;
            }
            tid = this.nextPO[tid];
          }
        } else if (op == PropertyPathOp.Star) {
          vis[visCnt] = fromTerm;
          visCnt += 1;
          outTerms[outCnt] = fromTerm;
          outCnt += 1;
          queue[qTail] = fromTerm;
          qTail += 1;
          while (qHead < qTail && outCnt < maxOut) {
            let cur: i32 = queue[qHead];
            qHead += 1;
            let sl: i32 = this.bySubjPred.findSlot(cur, prop1);
            let tid: i32 = this.bySubjPred.heads[sl] if sl >= 0 else -1;
            while (tid >= 0 && outCnt < maxOut) {
              if (this.triAlive[tid] != (0u8)) {
                let nxt: i32 = this.triO[tid];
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
              tid = this.nextSP[tid];
            }
          }
        } else if (op == PropertyPathOp.Plus) {
          vis[visCnt] = fromTerm;
          visCnt += 1;
          queue[qTail] = fromTerm;
          qTail += 1;
          while (qHead < qTail && outCnt < maxOut) {
            let cur: i32 = queue[qHead];
            qHead += 1;
            let sl: i32 = this.bySubjPred.findSlot(cur, prop1);
            let tid: i32 = this.bySubjPred.heads[sl] if sl >= 0 else -1;
            while (tid >= 0 && outCnt < maxOut) {
              if (this.triAlive[tid] != (0u8)) {
                let nxt: i32 = this.triO[tid];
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
              tid = this.nextSP[tid];
            }
          }
        } else if (op == PropertyPathOp.InversePlus) {
          vis[visCnt] = fromTerm;
          visCnt += 1;
          queue[qTail] = fromTerm;
          qTail += 1;
          while (qHead < qTail && outCnt < maxOut) {
            let cur: i32 = queue[qHead];
            qHead += 1;
            let sl: i32 = this.byPredObj.findSlot(prop1, cur);
            let tid: i32 = this.byPredObj.heads[sl] if sl >= 0 else -1;
            while (tid >= 0 && outCnt < maxOut) {
              if (this.triAlive[tid] != (0u8)) {
                let nxt: i32 = this.triS[tid];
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
              tid = this.nextPO[tid];
            }
          }
        } else if (op == PropertyPathOp.Sequence) {
          let sl1: i32 = this.bySubjPred.findSlot(fromTerm, prop1);
          let tid1: i32 = this.bySubjPred.heads[sl1] if sl1 >= 0 else -1;
          while (tid1 >= 0 && outCnt < maxOut) {
            if (this.triAlive[tid1] != (0u8) && prop2 > 0) {
              let mid: i32 = this.triO[tid1];
              let sl2: i32 = this.bySubjPred.findSlot(mid, prop2);
              let tid2: i32 = this.bySubjPred.heads[sl2] if sl2 >= 0 else -1;
              while (tid2 >= 0 && outCnt < maxOut) {
                if (this.triAlive[tid2] != (0u8)) {
                  outTerms[outCnt] = this.triO[tid2];
                  outCnt += 1;
                }
                tid2 = this.nextSP[tid2];
              }
            }
            tid1 = this.nextSP[tid1];
          }
        } else if (op == PropertyPathOp.Alternation) {
          let sl1: i32 = this.bySubjPred.findSlot(fromTerm, prop1);
          let tid1: i32 = this.bySubjPred.heads[sl1] if sl1 >= 0 else -1;
          while (tid1 >= 0 && outCnt < maxOut) {
            if (this.triAlive[tid1] != (0u8)) {
              outTerms[outCnt] = this.triO[tid1];
              outCnt += 1;
            }
            tid1 = this.nextSP[tid1];
          }
          if (prop2 > 0) {
            let sl2: i32 = this.bySubjPred.findSlot(fromTerm, prop2);
            let tid2: i32 = this.bySubjPred.heads[sl2] if sl2 >= 0 else -1;
            while (tid2 >= 0 && outCnt < maxOut) {
              if (this.triAlive[tid2] != (0u8)) {
                outTerms[outCnt] = this.triO[tid2];
                outCnt += 1;
              }
              tid2 = this.nextSP[tid2];
            }
          }
        }
    
    sc.exit();
    return outCnt;
      }
  }

  emitTermTurtle(bPtr: usize, termId: RdfTermId, isLit: bool): void {
    unsafe {
    let tp: usize = this.termPtr(termId);
    let tl: i32 = this.termLen(termId);
    if (tp == 0 || tl <= 0) {
      stdBufStr(bPtr as StdBuf, "<urn:ms:unknown>" as u8*);
      return;
    }
    if (isLit) {
      stdBufByte(bPtr as StdBuf, 34); // '"'
      for (let i: i32 = 0; i < tl; i += 1) {
        let ch: u8 = knLoadU8(tp + (i as usize));
        if (ch == 34 || ch == 92) {
          stdBufByte(bPtr as StdBuf, 92);
          stdBufByte(bPtr as StdBuf, ch as i32);
        } else if (ch == 10) {
          stdBufStr(bPtr as StdBuf, "\\n" as u8*);
        } else {
          stdBufByte(bPtr as StdBuf, ch as i32);
        }
      }
      stdBufByte(bPtr as StdBuf, 34);
      return;
    }
    // Check if URI or CURIE
    let hasColon: bool = false;
    let isHttpOrUrn: bool = false;
    if (tl >= 4 && knLoadU8(tp) == 117 && knLoadU8(tp + 1) == 114 && knLoadU8(tp + 2) == 110 && knLoadU8(tp + 3) == 58) {
      isHttpOrUrn = true;
    }
    if (tl >= 7 && knLoadU8(tp) == 104 && knLoadU8(tp + 1) == 116 && knLoadU8(tp + 2) == 116 && knLoadU8(tp + 3) == 112) {
      isHttpOrUrn = true;
    }
    if (isHttpOrUrn) {
      stdBufByte(bPtr as StdBuf, 60);
      stdBufSlice(bPtr as StdBuf, tp, tl);
      stdBufByte(bPtr as StdBuf, 62);
      return;
    }
    for (let i: i32 = 0; i < tl; i += 1) {
      if (knLoadU8(tp + (i as usize)) == 58) {
        hasColon = true;
        break;
      }
    }
    if (hasColon) {
      stdBufSlice(bPtr as StdBuf, tp, tl);
    } else {
      stdBufStr(bPtr as StdBuf, "ms:" as u8*);
      stdBufSlice(bPtr as StdBuf, tp, tl);
    }
      }
  }

  emitTermNTriple(bPtr: usize, termId: RdfTermId, isLit: bool): void {
    unsafe {
    let tp: usize = this.termPtr(termId);
    let tl: i32 = this.termLen(termId);
    if (tp == 0 || tl <= 0) {
      stdBufStr(bPtr as StdBuf, "<urn:ms:unknown>" as u8*);
      return;
    }
    if (isLit) {
      this.emitTermTurtle(bPtr, termId, true);
      return;
    }
    stdBufByte(bPtr as StdBuf, 60); // '<'
    let isFullIri: bool = (tl >= 4 && knLoadU8(tp) == 117 && knLoadU8(tp + 1) == 114 && knLoadU8(tp + 2) == 110 && knLoadU8(tp + 3) == 58) ||
                          (tl >= 7 && knLoadU8(tp) == 104 && knLoadU8(tp + 1) == 116 && knLoadU8(tp + 2) == 116 && knLoadU8(tp + 3) == 112);
    if (!isFullIri) {
      stdBufStr(bPtr as StdBuf, "urn:modelscript:" as u8*);
    }
    stdBufSlice(bPtr as StdBuf, tp, tl);
    stdBufByte(bPtr as StdBuf, 62); // '>'
      }
  }

  exportToTurtle(buf: StdBuf): i32 {
    unsafe {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr as StdBuf);
    stdBufStr(bPtr as StdBuf, "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n" as u8*);
    stdBufStr(bPtr as StdBuf, "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n" as u8*);
    stdBufStr(bPtr as StdBuf, "@prefix owl: <http://www.w3.org/2002/07/owl#> .\n" as u8*);
    stdBufStr(bPtr as StdBuf, "@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .\n" as u8*);
    stdBufStr(bPtr as StdBuf, "@prefix bfo: <http://purl.obolibrary.org/obo/BFO_> .\n" as u8*);
    stdBufStr(bPtr as StdBuf, "@prefix iof: <https://spec.industrialontologies.org/ontology/core/Core/> .\n" as u8*);
    stdBufStr(bPtr as StdBuf, "@prefix ms: <https://modelscript.org/ontology#> .\n\n" as u8*);
    for (let i: i32 = 0; i < this.tripleCount; i += 1) {
      if (this.triAlive[i] == (0u8)) continue;
      this.emitTermTurtle(bPtr, this.triS[i] as RdfTermId, false);
      stdBufByte(bPtr as StdBuf, 32);
      this.emitTermTurtle(bPtr, this.triP[i] as RdfTermId, false);
      stdBufByte(bPtr as StdBuf, 32);
      this.emitTermTurtle(bPtr, this.triO[i] as RdfTermId, this.triIsLit[i] != (0u8));
      stdBufStr(bPtr as StdBuf, " .\n" as u8*);
    }
    return stdBufLen(bPtr as StdBuf) - startLen;
      }
  }

  exportToNTriples(buf: StdBuf): i32 {
    unsafe {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr as StdBuf);
    for (let i: i32 = 0; i < this.tripleCount; i += 1) {
      if (this.triAlive[i] == (0u8)) continue;
      this.emitTermNTriple(bPtr, this.triS[i] as RdfTermId, false);
      stdBufByte(bPtr as StdBuf, 32);
      this.emitTermNTriple(bPtr, this.triP[i] as RdfTermId, false);
      stdBufByte(bPtr as StdBuf, 32);
      this.emitTermNTriple(bPtr, this.triO[i] as RdfTermId, this.triIsLit[i] != (0u8));
      stdBufStr(bPtr as StdBuf, " .\n" as u8*);
    }
    return stdBufLen(bPtr as StdBuf) - startLen;
      }
  }

  exportRdf(buf: StdBuf, fmt: RdfFormat): i32 {
    let n: i32 = 0;
    if (fmt == RdfFormat.Turtle) { n = this.exportToTurtle(buf); } else if (fmt == RdfFormat.NTriples) { n = this.exportToNTriples(buf); }
    return n;
  }
}

// --- SWRL Rule Engine ---

export class SwrlAtom {
  kind: SwrlAtomKind;
  builtInOp: SwrlBuiltInOp;
  predOrClass: i32;
  arg1: i32; // >0 constant RdfTermId, <0 var -(slot + 1)
  arg2: i32;
  arg3: i32;
}

export class SwrlRule {
  bodyStart: i32;
  bodyLen: i32;
  headStart: i32;
  headLen: i32;
}

function swrlParseF64(p: usize, len: i32, outOk: u8*): f64 {
  unsafe {
  outOk[0] = 0u8;
  if (p == 0 || len <= 0) return 0.0;
  let i: i32 = 0;
  let neg: bool = false;
  let c0: u8 = knLoadU8(p);
  if (c0 == 45) { neg = true; i = 1; }
  else if (c0 == 43) { i = 1; }
  let ip: f64 = 0.0;
  let fp: f64 = 0.0;
  let fd: f64 = 1.0;
  let inF: bool = false;
  let digs: i32 = 0;
  while (i < len) {
    let ch: u8 = knLoadU8(p + (i as usize));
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
  outOk[0] = 1u8;
  let v: f64 = ip + fp;
  return -v if neg else v;
  }
}

function resolveSwrlTerm(arg: i32, row: i32*, maxVars: i32): i32 {
  unsafe {
  if (arg < 0) {
    let sl: i32 = (-arg) - 1;
    return row[sl] if (sl >= 0 && sl < maxVars) else 0;
  }
  return arg;
  }
}

export class SwrlEngine {
  bgp: BgpIndex;
  atomsPtr: SwrlAtom;
  atomCount: i32;
  atomCap: i32;
  rulesPtr: SwrlRule;
  ruleCount: i32;
  ruleCap: i32;
  sameAsId: i32;
  diffFromId: i32;
  okFlags: u8*;

  static create(bgp: BgpIndex): SwrlEngine {
    unsafe {
    let e: SwrlEngine = new SwrlEngine();
    e.bgp = bgp;
    e.atomCap = 256;
    e.atomCount = 0;
    e.atomsPtr = knAlloc(e.atomCap * (sizeof(SwrlAtom) as i32)) as SwrlAtom;
    e.ruleCap = 64;
    e.ruleCount = 0;
    e.rulesPtr = knAlloc(e.ruleCap * (sizeof(SwrlRule) as i32)) as SwrlRule;
    e.sameAsId = bgp.intern("owl:sameAs" as usize, 10) as i32;
    e.diffFromId = bgp.intern("owl:differentFrom" as usize, 17) as i32;
    e.okFlags = knAlloc(8) as u8*;
    return e;
      }
  }

  pushAtom(atom: SwrlAtom): i32 {
    unsafe {
    if (this.atomCount >= this.atomCap) {
      let nc: i32 = this.atomCap * 2;
      let na: SwrlAtom = knAlloc(nc * (sizeof(SwrlAtom) as i32)) as SwrlAtom;
      for (let i: i32 = 0; i < this.atomCount; i += 1) na[i] = this.atomsPtr[i];
      this.atomsPtr = na;
      this.atomCap = nc;
    }
    let idx: i32 = this.atomCount;
    this.atomCount = idx + 1;
    this.atomsPtr[idx] = atom;
    return idx;
      }
  }

  addRule(
    body: SwrlAtom,
    bodyLen: i32,
    head: SwrlAtom,
    headLen: i32
  ): i32 {
    unsafe {
    if (this.ruleCount >= this.ruleCap) {
      let nc: i32 = this.ruleCap * 2;
      let nr: SwrlRule = knAlloc(nc * (sizeof(SwrlRule) as i32)) as SwrlRule;
      for (let i: i32 = 0; i < this.ruleCount; i += 1) nr[i] = this.rulesPtr[i];
      this.rulesPtr = nr;
      this.ruleCap = nc;
    }
    let bStart: i32 = this.atomCount;
    for (let i: i32 = 0; i < bodyLen; i += 1) this.pushAtom(body[i]);
    let hStart: i32 = this.atomCount;
    for (let i: i32 = 0; i < headLen; i += 1) this.pushAtom(head[i]);

    let rid: i32 = this.ruleCount;
    this.ruleCount = rid + 1;
    this.rulesPtr[rid] = SwrlRule {
      bodyStart: bStart,
      bodyLen: bodyLen,
      headStart: hStart,
      headLen: headLen,
    };
    return rid;
      }
  }

  internNum(val: f64): i32 {
    unsafe {
    let b: StdBuf = stdBufNew(64);
    let bPtr: usize = b as usize;
    // Emit integer if exact, otherwise fixed 4-decimal representation
    let rounded: i64 = ((val + 0.5) if val >= 0.0 else (val - 0.5)) as i64;
    let diff: f64 = val - (rounded as f64);
    if (diff < 0.0) diff = -diff;
    if (diff < 1e-9) {
      stdBufI32(bPtr as StdBuf, rounded as i32);
    } else {
      let scaled: i64 = ((val * 10000.0 + 0.5) if val >= 0.0 else (val * 10000.0 - 0.5)) as i64;
      if (scaled < 0) {
        stdBufByte(bPtr as StdBuf, 45);
        scaled = -scaled;
      }
      let ip: i64 = scaled / 10000;
      let fp: i64 = scaled % 10000;
      stdBufI32(bPtr as StdBuf, ip as i32);
      stdBufByte(bPtr as StdBuf, 46);
      if (fp < 1000) stdBufByte(bPtr as StdBuf, 48);
      if (fp < 100) stdBufByte(bPtr as StdBuf, 48);
      if (fp < 10) stdBufByte(bPtr as StdBuf, 48);
      stdBufI32(bPtr as StdBuf, fp as i32);
    }
    return this.bgp.intern(b.data as usize, b.len) as i32;
      }
  }

  evalBuiltIn(atom: SwrlAtom, row: i32*, maxVars: i32): bool {
    unsafe {
    let op: SwrlBuiltInOp = atom.builtInOp;

    if (op == SwrlBuiltInOp.SwrlEqual || op == SwrlBuiltInOp.SwrlNotEqual) {
      let t1: i32 = resolveSwrlTerm(atom.arg1, row, maxVars);
      let t2: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
      if (t1 <= 0 || t2 <= 0) return false;
      return (t1 == t2) if op == SwrlBuiltInOp.SwrlEqual else (t1 != t2);
    }

    if (op == SwrlBuiltInOp.SwrlLessThan || op == SwrlBuiltInOp.SwrlLessThanOrEqual ||
        op == SwrlBuiltInOp.SwrlGreaterThan || op == SwrlBuiltInOp.SwrlGreaterThanOrEqual) {
      let t1: i32 = resolveSwrlTerm(atom.arg1, row, maxVars);
      let t2: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
      if (t1 <= 0 || t2 <= 0) return false;
      let v1: f64 = swrlParseF64(this.bgp.termPtr(t1 as RdfTermId), this.bgp.termLen(t1 as RdfTermId), ((this.okFlags as usize) + ((0) as usize)) as u8*);
      let v2: f64 = swrlParseF64(this.bgp.termPtr(t2 as RdfTermId), this.bgp.termLen(t2 as RdfTermId), ((this.okFlags as usize) + ((1) as usize)) as u8*);
      if (this.okFlags[0] == (0u8) || this.okFlags[1] == (0u8)) return false;
      let cmp: bool = false;
      if (op == SwrlBuiltInOp.SwrlLessThan) { cmp = v1 < v2; } else if (op == SwrlBuiltInOp.SwrlLessThanOrEqual) { cmp = v1 <= v2; } else if (op == SwrlBuiltInOp.SwrlGreaterThan) { cmp = v1 > v2; } else if (op == SwrlBuiltInOp.SwrlGreaterThanOrEqual) { cmp = v1 >= v2; } else {}
      return cmp;
    }

    if (op == SwrlBuiltInOp.SwrlStringConcat) {
      let t1: i32 = resolveSwrlTerm(atom.arg2, row, maxVars);
      let t2: i32 = resolveSwrlTerm(atom.arg3, row, maxVars);
      if (t1 <= 0 || t2 <= 0) return false;
      let p1: usize = this.bgp.termPtr(t1 as RdfTermId);
      let l1: i32 = this.bgp.termLen(t1 as RdfTermId);
      let p2: usize = this.bgp.termPtr(t2 as RdfTermId);
      let l2: i32 = this.bgp.termLen(t2 as RdfTermId);
      let catBuf: u8* = knAlloc(l1 + l2 + 1) as u8*;
      for (let i: i32 = 0; i < l1; i += 1) catBuf[i] = knLoadU8(p1 + (i as usize));
      for (let i: i32 = 0; i < l2; i += 1) catBuf[l1 + i] = knLoadU8(p2 + (i as usize));
      let resTerm: i32 = this.bgp.intern(catBuf as usize, l1 + l2) as i32;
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
    let a: f64 = swrlParseF64(this.bgp.termPtr(tA as RdfTermId), this.bgp.termLen(tA as RdfTermId), ((this.okFlags as usize) + ((0) as usize)) as u8*);
    let b: f64 = swrlParseF64(this.bgp.termPtr(tB as RdfTermId), this.bgp.termLen(tB as RdfTermId), ((this.okFlags as usize) + ((1) as usize)) as u8*);
    if (this.okFlags[0] == (0u8) || this.okFlags[1] == (0u8)) return false;

    let outVal: f64 = 0.0;
    if (op == SwrlBuiltInOp.SwrlAdd) { outVal = a + b; } else if (op == SwrlBuiltInOp.SwrlSubtract) { outVal = a - b; } else if (op == SwrlBuiltInOp.SwrlMultiply) { outVal = a * b; } else if (op == SwrlBuiltInOp.SwrlDivide) {
        if (b == 0.0) return false;
        outVal = a / b;
      } else { return false; }
    let outTerm: i32 = this.internNum(outVal);
    if (atom.arg1 < 0) {
      let outSlot: i32 = (-atom.arg1) - 1;
      if (outSlot < 0 || outSlot >= maxVars) return false;
      if (row[outSlot] > 0) return row[outSlot] == outTerm;
      row[outSlot] = outTerm;
      return true;
    }
    return atom.arg1 == outTerm;
      }
  }

  evalFixpoint(maxPasses: i32, maxVars: i32): i32 {
    unsafe {
    let totalAdded: i32 = 0;
    let passes: i32 = 0;
    let nv: i32 = maxVars if maxVars > 1 else 8;
    let sc: ScratchScope = scratchScope(this.bgp.scratch);
    
      let patBuf: TriplePattern = sc.allocBytes(32 * (sizeof(TriplePattern) as i32)) as TriplePattern;
      let filterBuf: SwrlAtom = sc.allocBytes(32 * (sizeof(SwrlAtom) as i32)) as SwrlAtom;
      let workRow: i32* = sc.allocI32(nv);

      while (passes < maxPasses) {
        let passAdded: i32 = 0;
        passes += 1;

        for (let ri: i32 = 0; ri < this.ruleCount; ri += 1) {
          let r: SwrlRule = this.rulesPtr[ri];
          let pCnt: i32 = 0;
          let fCnt: i32 = 0;
          for (let bi: i32 = 0; bi < r.bodyLen; bi += 1) {
            let a: SwrlAtom = this.atomsPtr[r.bodyStart + bi];
            if (a.kind == SwrlAtomKind.ClassAtom && pCnt < 32) {
              patBuf[pCnt] = TriplePattern { s: a.arg1, p: this.bgp.rdfTypeId as i32, o: a.predOrClass };
              pCnt += 1;
            } else if ((a.kind == SwrlAtomKind.IndividualPropertyAtom || a.kind == SwrlAtomKind.DataPropertyAtom) && pCnt < 32) {
              patBuf[pCnt] = TriplePattern { s: a.arg1, p: a.predOrClass, o: a.arg2 };
              pCnt += 1;
            } else if (fCnt < 32) {
              filterBuf[fCnt] = a;
              fCnt += 1;
            }
          }

          let res: BgpResult = this.bgp.bgpJoin(patBuf, pCnt, nv) if pCnt > 0 else BgpResult.create(nv, 4);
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
                if (!this.evalBuiltIn(fa, workRow, nv)) {
                  passFilters = false;
                  break;
                }
              } else if (fa.kind == SwrlAtomKind.SameIndividualAtom) {
                let t1: i32 = workRow[(-fa.arg1) - 1] if fa.arg1 < 0 else fa.arg1;
                let t2: i32 = workRow[(-fa.arg2) - 1] if fa.arg2 < 0 else fa.arg2;
                if (t1 != t2 && !this.bgp.hasFact(t1, this.sameAsId, t2)) {
                  passFilters = false;
                  break;
                }
              } else if (fa.kind == SwrlAtomKind.DifferentIndividualsAtom) {
                let t1: i32 = workRow[(-fa.arg1) - 1] if fa.arg1 < 0 else fa.arg1;
                let t2: i32 = workRow[(-fa.arg2) - 1] if fa.arg2 < 0 else fa.arg2;
                if (t1 == t2 && !this.bgp.hasFact(t1, this.diffFromId, t2)) {
                  passFilters = false;
                  break;
                }
              }
            }
            if (!passFilters) continue;

            for (let hi: i32 = 0; hi < r.headLen; hi += 1) {
              let ha: SwrlAtom = this.atomsPtr[r.headStart + hi];
              if (ha.kind == SwrlAtomKind.ClassAtom) {
                let s: i32 = workRow[(-ha.arg1) - 1] if ha.arg1 < 0 else ha.arg1;
                if (this.bgp.addFact(s, this.bgp.rdfTypeId as i32, ha.predOrClass, false)) passAdded += 1;
              } else if (ha.kind == SwrlAtomKind.IndividualPropertyAtom) {
                let s: i32 = workRow[(-ha.arg1) - 1] if ha.arg1 < 0 else ha.arg1;
                let o: i32 = workRow[(-ha.arg2) - 1] if ha.arg2 < 0 else ha.arg2;
                if (this.bgp.addFact(s, ha.predOrClass, o, false)) passAdded += 1;
              } else if (ha.kind == SwrlAtomKind.DataPropertyAtom) {
                let s: i32 = workRow[(-ha.arg1) - 1] if ha.arg1 < 0 else ha.arg1;
                let o: i32 = workRow[(-ha.arg2) - 1] if ha.arg2 < 0 else ha.arg2;
                if (this.bgp.addFact(s, ha.predOrClass, o, true)) passAdded += 1;
              } else if (ha.kind == SwrlAtomKind.SameIndividualAtom) {
                let s: i32 = workRow[(-ha.arg1) - 1] if ha.arg1 < 0 else ha.arg1;
                let o: i32 = workRow[(-ha.arg2) - 1] if ha.arg2 < 0 else ha.arg2;
                if (this.bgp.addFact(s, this.sameAsId, o, false)) passAdded += 1;
              }
            }
          }
        }
        totalAdded += passAdded;
        if (passAdded == 0) break;
      }
    
    sc.exit();
    return totalAdded;
      }
  }
}
