// SPDX-License-Identifier: AGPL-3.0-or-later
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

import { stdAlloc, stdArenaMark, stdArenaReset, stdSliceEq } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { cosF64, fabs, fmax, fmin, isFiniteF64, powF64, sinF64, sqrtF64 } from "../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, mulDown, mulUp, subDown, subUp } from "../solve/interval";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";
import { StringInterner, stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../text/interner";
import { DpllTStatus, DpllTSolver, RelOp, invertRelOp } from "./dpll-t";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "./lra-simplex";
import { SatResult, SatSolver, TriState } from "./sat";

// ============================================================================
// Type-Safe Newtypes, Enums, & FNV-1a Hashing Helpers
// ============================================================================

export newtype ProofKeyId = i32;
export newtype ContractId = i32;
export newtype EventInstId = i32;
export newtype RegionId = i32;
export newtype ExprNodeId = i32;
export newtype SummaryId = i32;

export enum ProofStatus {
  Unchecked = 0,
  CertifiedSafe = 1,
  Falsified = 2,
  Unknown = 3,
}

export enum ProofRigor {
  Rigorous = 0,
  FloatSound = 1,
  Heuristic = 2,
}

export enum SourceLang {
  LangC = 0,
  LangFortran = 1,
  LangAmpl = 2,
  LangModelica = 3,
  LangPscad = 4,
  LangPsse = 5,
  LangOther = 6,
}

export enum CoVerifyStatus {
  CertifiedSafe = 0,
  Violated = 1,
  RelationalDrift = 2,
  Unknown = 3,
}

export enum ContractRelOp {
  RelLe = 0,
  RelGe = 1,
  RelEq = 2,
}

export enum ViolationCode {
  None = 0,
  DispatchNotOptimal = 1,
  DispatchNotFeasible = 2,
  KktGapExceeded = 3,
  ActiveLimitViolation = 4,
  PlantNotSafe = 5,
  MissingStateBound = 6,
  StateBoundViolation = 7,
  SafetyMarginViolation = 8,
  CctViolation = 9,
  PassivityViolation = 10,
  FloatErrorExceedsEpsilon = 11,
  RelationalBoundInconsistent = 12,
  RelationalDrift = 13,
  DimMismatch = 14,
  DimUnknownUnit = 15,
  DimParseError = 16,
  ContractNotSafe = 17,
}

@no_gc
export fn fnv1aHash64(p: usize, len: i32, seed: u64): u64 {
  let h: u64 = seed;
  if (p == 0 || len <= 0) return h;
  let prime: u64 = 1099511628211 as u64;
  for (let i: i32 = 0; i < len; i += 1) {
    let b: u64 = load<u8>(p + (i as usize)) as u64;
    h = (h ^ b) * prime;
  }
  return h;
}

@no_gc
export fn fnv1aHashBytes(p: usize, len: i32): u64 {
  return fnv1aHash64(p, len, 14695981039346656037 as u64);
}

@no_gc
export fn fnv1aMixU64(h: u64, val: u64): u64 {
  let x: u64 = h ^ val;
  return x * (1099511628211 as u64);
}

@no_gc
export fn fnv1aMixF64(h: u64, val: f64): u64 {
  let tmp: i64 = (val * 1000000.0) as i64;
  return fnv1aMixU64(h, tmp as u64);
}

@no_gc
fn asciiToLower(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

@no_gc
fn asciiToUpper(c: i32): i32 {
  if (c >= 97 && c <= 122) return c - 32;
  return c;
}

@no_gc
fn sliceEqIgnoreCase(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aPtr == 0 || bPtr == 0) return aLen == 0;
  for (let i: i32 = 0; i < aLen; i += 1) {
    let ca: i32 = asciiToLower(load<u8>(aPtr + (i as usize)) as i32);
    let cb: i32 = asciiToLower(load<u8>(bPtr + (i as usize)) as i32);
    if (ca != cb) return false;
  }
  return true;
}

@no_gc
fn sliceContains(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0) return true;
  if (hayPtr == 0 || needlePtr == 0 || hayLen < needleLen) return false;
  let limit: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= limit; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < needleLen; j += 1) {
      if (load<u8>(hayPtr + ((i + j) as usize)) != load<u8>(needlePtr + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

@no_gc
fn sliceContainsUpper(hayPtr: usize, hayLen: i32, upperNeedlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0) return true;
  if (hayPtr == 0 || upperNeedlePtr == 0 || hayLen < needleLen) return false;
  let limit: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= limit; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < needleLen; j += 1) {
      let c: i32 = asciiToUpper(load<u8>(hayPtr + ((i + j) as usize)) as i32);
      if (c != (load<u8>(upperNeedlePtr + (j as usize)) as i32)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// ============================================================================
// 1. FNV-1a Keyed Verification Proof Cache (proof_cache.ts)
// ============================================================================

const PC_EMPTY: i32 = 0;
const PC_FULL: i32 = 1;
const PC_TOMB: i32 = 2;

export struct ProofCache {
  internerPtr: usize;
  entryCount: i32;
  entryCap: i32;
  fpStrIds: ptr<i32>;
  engineStrIds: ptr<i32>;
  certStrIds: ptr<i32>;
  keyHashes: ptr<u64>;
  statuses: ptr<i32>;
  rigors: ptr<i32>;
  encLos: ptr<f64>;
  encHis: ptr<f64>;
  hitCounts: ptr<i32>;
  validFlags: ptr<u8>;

  bucketCap: i32;
  bucketStates: ptr<i32>;
  bucketSlots: ptr<i32>;
  activeCount: i32;
  tombstones: i32;
  totalHits: i32;
  totalMisses: i32;

  export fn create(initCap: i32): ptr<ProofCache> {
    let eCap: i32 = initCap > 16 ? initCap : 32;
    let bCap: i32 = 64;
    while (bCap < eCap * 2) bCap = bCap << 1;

    let pc: ptr<ProofCache> = stdAlloc(sizeof(ProofCache) as i32) as ptr<ProofCache>;
    pc.internerPtr = stringInternerNew(0, 128, 4096);
    pc.entryCount = 0;
    pc.entryCap = eCap;
    pc.fpStrIds = stdAlloc(eCap * 4) as ptr<i32>;
    pc.engineStrIds = stdAlloc(eCap * 4) as ptr<i32>;
    pc.certStrIds = stdAlloc(eCap * 4) as ptr<i32>;
    pc.keyHashes = stdAlloc(eCap * 8) as ptr<u64>;
    pc.statuses = stdAlloc(eCap * 4) as ptr<i32>;
    pc.rigors = stdAlloc(eCap * 4) as ptr<i32>;
    pc.encLos = stdAlloc(eCap * 8) as ptr<f64>;
    pc.encHis = stdAlloc(eCap * 8) as ptr<f64>;
    pc.hitCounts = stdAlloc(eCap * 4) as ptr<i32>;
    pc.validFlags = stdAlloc(eCap) as ptr<u8>;

    pc.bucketCap = bCap;
    pc.bucketStates = stdAlloc(bCap * 4) as ptr<i32>;
    pc.bucketSlots = stdAlloc(bCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < bCap; i += 1) {
      pc.bucketStates[i] = PC_EMPTY;
      pc.bucketSlots[i] = -1;
    }
    pc.activeCount = 0;
    pc.tombstones = 0;
    pc.totalHits = 0;
    pc.totalMisses = 0;
    return pc;
  }

  export fn computeSourceFingerprint(srcPtr: usize, srcLen: i32, saltPtr: usize, saltLen: i32): u64 {
    let h: u64 = 14695981039346656037 as u64;
    if (saltPtr != 0 && saltLen > 0) {
      h = fnv1aHash64(saltPtr, saltLen, h);
      h = fnv1aMixU64(h, 0xFF as u64);
    }
    if (srcPtr != 0 && srcLen > 0) {
      h = fnv1aHash64(srcPtr, srcLen, h);
    }
    return h;
  }

  export fn peek(self: ptr<ProofCache>, fpPtr: usize, fpLen: i32, enginePtr: usize, engineLen: i32): ProofKeyId {
    let fpId: i32 = stringInternerIntern(self.internerPtr, fpPtr, fpLen);
    let engId: i32 = stringInternerIntern(self.internerPtr, enginePtr, engineLen);
    let kh: u64 = fnv1aHashBytes(fpPtr, fpLen);
    kh = fnv1aMixU64(kh, 0x3A3A as u64);
    kh = fnv1aHash64(enginePtr, engineLen, kh);

    let mask: i32 = self.bucketCap - 1;
    let slot: i32 = (kh as i32) & mask;
    while (true) {
      let st: i32 = self.bucketStates[slot];
      if (st == PC_EMPTY) return (-1) as ProofKeyId;
      if (st == PC_FULL) {
        let idx: i32 = self.bucketSlots[slot];
        if (idx >= 0 && self.validFlags[idx] != 0 && self.keyHashes[idx] == kh) {
          if (self.fpStrIds[idx] == fpId && self.engineStrIds[idx] == engId) {
            return idx as ProofKeyId;
          }
        }
      }
      slot = (slot + 1) & mask;
    }
    return (-1) as ProofKeyId;
  }

  export fn lookup(self: ptr<ProofCache>, fpPtr: usize, fpLen: i32, enginePtr: usize, engineLen: i32): ProofKeyId {
    let id: ProofKeyId = self.peek(fpPtr, fpLen, enginePtr, engineLen);
    let idx: i32 = id as i32;
    if (idx >= 0) {
      self.hitCounts[idx] = self.hitCounts[idx] + 1;
      self.totalHits = self.totalHits + 1;
    } else {
      self.totalMisses = self.totalMisses + 1;
    }
    return id;
  }

  export fn lookupHashed(self: ptr<ProofCache>, fpHash: u64, engineId: i32): ProofKeyId {
    let kh: u64 = fnv1aMixU64(fpHash, engineId as u64);
    let mask: i32 = self.bucketCap - 1;
    let slot: i32 = (kh as i32) & mask;
    while (true) {
      let st: i32 = self.bucketStates[slot];
      if (st == PC_EMPTY) {
        self.totalMisses = self.totalMisses + 1;
        return (-1) as ProofKeyId;
      }
      if (st == PC_FULL) {
        let idx: i32 = self.bucketSlots[slot];
        if (idx >= 0 && self.validFlags[idx] != 0 && self.keyHashes[idx] == kh && self.engineStrIds[idx] == engineId) {
          self.hitCounts[idx] = self.hitCounts[idx] + 1;
          self.totalHits = self.totalHits + 1;
          return idx as ProofKeyId;
        }
      }
      slot = (slot + 1) & mask;
    }
    return (-1) as ProofKeyId;
  }

  export fn put(
    self: ptr<ProofCache>,
    fpPtr: usize,
    fpLen: i32,
    enginePtr: usize,
    engineLen: i32,
    status: ProofStatus,
    rigor: ProofRigor,
    certPtr: usize,
    certLen: i32,
    lo: f64,
    hi: f64,
  ): ProofKeyId {
    let fpId: i32 = stringInternerIntern(self.internerPtr, fpPtr, fpLen);
    let engId: i32 = stringInternerIntern(self.internerPtr, enginePtr, engineLen);
    let certId: i32 = certPtr != 0 && certLen > 0 ? stringInternerIntern(self.internerPtr, certPtr, certLen) : -1;

    let kh: u64 = fnv1aHashBytes(fpPtr, fpLen);
    kh = fnv1aMixU64(kh, 0x3A3A as u64);
    kh = fnv1aHash64(enginePtr, engineLen, kh);

    return pcInsertRaw(self, fpId, engId, certId, kh, status, rigor, lo, hi);
  }

  export fn putHashed(
    self: ptr<ProofCache>,
    fpHash: u64,
    engineId: i32,
    status: ProofStatus,
    rigor: ProofRigor,
    lo: f64,
    hi: f64,
  ): ProofKeyId {
    let kh: u64 = fnv1aMixU64(fpHash, engineId as u64);
    return pcInsertRaw(self, -1, engineId, -1, kh, status, rigor, lo, hi);
  }

  export fn invalidate(self: ptr<ProofCache>, fpPtr: usize, fpLen: i32, enginePtr: usize, engineLen: i32): bool {
    let fpId: i32 = stringInternerIntern(self.internerPtr, fpPtr, fpLen);
    let engId: i32 = stringInternerIntern(self.internerPtr, enginePtr, engineLen);
    let kh: u64 = fnv1aHashBytes(fpPtr, fpLen);
    kh = fnv1aMixU64(kh, 0x3A3A as u64);
    kh = fnv1aHash64(enginePtr, engineLen, kh);

    let mask: i32 = self.bucketCap - 1;
    let slot: i32 = (kh as i32) & mask;
    while (true) {
      let st: i32 = self.bucketStates[slot];
      if (st == PC_EMPTY) return false;
      if (st == PC_FULL) {
        let idx: i32 = self.bucketSlots[slot];
        if (idx >= 0 && self.keyHashes[idx] == kh && self.fpStrIds[idx] == fpId && self.engineStrIds[idx] == engId) {
          self.validFlags[idx] = 0;
          self.bucketStates[slot] = PC_TOMB;
          self.bucketSlots[slot] = -1;
          self.activeCount = self.activeCount - 1;
          self.tombstones = self.tombstones + 1;
          return true;
        }
      }
      slot = (slot + 1) & mask;
    }
    return false;
  }

  export fn invalidateFingerprint(self: ptr<ProofCache>, fpPtr: usize, fpLen: i32): i32 {
    let fpId: i32 = stringInternerIntern(self.internerPtr, fpPtr, fpLen);
    let removed: i32 = 0;
    for (let slot: i32 = 0; slot < self.bucketCap; slot += 1) {
      if (self.bucketStates[slot] == PC_FULL) {
        let idx: i32 = self.bucketSlots[slot];
        if (idx >= 0 && self.validFlags[idx] != 0 && self.fpStrIds[idx] == fpId) {
          self.validFlags[idx] = 0;
          self.bucketStates[slot] = PC_TOMB;
          self.bucketSlots[slot] = -1;
          self.activeCount = self.activeCount - 1;
          self.tombstones = self.tombstones + 1;
          removed += 1;
        }
      }
    }
    return removed;
  }

  export fn clear(self: ptr<ProofCache>): void {
    for (let i: i32 = 0; i < self.bucketCap; i += 1) {
      self.bucketStates[i] = PC_EMPTY;
      self.bucketSlots[i] = -1;
    }
    self.entryCount = 0;
    self.activeCount = 0;
    self.tombstones = 0;
  }

  export fn size(self: ptr<ProofCache>): i32 { return self.activeCount; }
  export fn hits(self: ptr<ProofCache>): i32 { return self.totalHits; }
  export fn misses(self: ptr<ProofCache>): i32 { return self.totalMisses; }

  export fn getStatus(self: ptr<ProofCache>, id: ProofKeyId): ProofStatus {
    let i: i32 = id as i32;
    if (i < 0 || i >= self.entryCount || self.validFlags[i] == 0) return ProofStatus.Unknown;
    return self.statuses[i] as ProofStatus;
  }

  export fn getHits(self: ptr<ProofCache>, id: ProofKeyId): i32 {
    let i: i32 = id as i32;
    if (i < 0 || i >= self.entryCount) return 0;
    return self.hitCounts[i];
  }

  export fn getEnclosure(self: ptr<ProofCache>, id: ProofKeyId): Interval {
    let i: i32 = id as i32;
    if (i < 0 || i >= self.entryCount) return Interval.empty();
    return Interval.fromBounds(self.encLos[i], self.encHis[i]);
  }

  export fn exportJson(self: ptr<ProofCache>): usize {
    let b: usize = stdBufNew(512);
    stdBufStr(b, "{\"schemaVersion\":\"1.0.0\",\"entries\":[" as ptr<u8>);
    let first: bool = true;
    for (let i: i32 = 0; i < self.entryCount; i += 1) {
      if (self.validFlags[i] == 0) continue;
      if (!first) stdBufByte(b, 44);
      first = false;
      stdBufStr(b, "{\"fingerprint\":\"" as ptr<u8>);
      let fpId: i32 = self.fpStrIds[i];
      if (fpId >= 0) {
        stdBufSlice(b, stringInternerPtr(self.internerPtr, fpId), stringInternerLen(self.internerPtr, fpId));
      } else {
        stdBufI32(b, self.keyHashes[i] as i32);
      }
      stdBufStr(b, "\",\"engine\":\"" as ptr<u8>);
      let eId: i32 = self.engineStrIds[i];
      if (eId >= 0) {
        stdBufSlice(b, stringInternerPtr(self.internerPtr, eId), stringInternerLen(self.internerPtr, eId));
      }
      stdBufStr(b, "\",\"hitCount\":" as ptr<u8>);
      stdBufI32(b, self.hitCounts[i]);
      stdBufByte(b, 125);
    }
    stdBufStr(b, "]}" as ptr<u8>);
    return b;
  }
}

function pcGrowEntries(pc: ptr<ProofCache>): void {
  let nc: i32 = pc.entryCap * 2;
  let nFp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nEng: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nCert: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nKh: ptr<u64> = stdAlloc(nc * 8) as ptr<u64>;
  let nSt: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nRg: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nLo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let nHi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let nHc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nVf: ptr<u8> = stdAlloc(nc) as ptr<u8>;
  for (let i: i32 = 0; i < pc.entryCount; i += 1) {
    nFp[i] = pc.fpStrIds[i];
    nEng[i] = pc.engineStrIds[i];
    nCert[i] = pc.certStrIds[i];
    nKh[i] = pc.keyHashes[i];
    nSt[i] = pc.statuses[i];
    nRg[i] = pc.rigors[i];
    nLo[i] = pc.encLos[i];
    nHi[i] = pc.encHis[i];
    nHc[i] = pc.hitCounts[i];
    nVf[i] = pc.validFlags[i];
  }
  pc.fpStrIds = nFp;
  pc.engineStrIds = nEng;
  pc.certStrIds = nCert;
  pc.keyHashes = nKh;
  pc.statuses = nSt;
  pc.rigors = nRg;
  pc.encLos = nLo;
  pc.encHis = nHi;
  pc.hitCounts = nHc;
  pc.validFlags = nVf;
  pc.entryCap = nc;
}

function pcRehash(pc: ptr<ProofCache>, newBCap: i32): void {
  let nBs: ptr<i32> = stdAlloc(newBCap * 4) as ptr<i32>;
  let nBsl: ptr<i32> = stdAlloc(newBCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < newBCap; i += 1) {
    nBs[i] = PC_EMPTY;
    nBsl[i] = -1;
  }
  let mask: i32 = newBCap - 1;
  for (let i: i32 = 0; i < pc.entryCount; i += 1) {
    if (pc.validFlags[i] == 0) continue;
    let slot: i32 = (pc.keyHashes[i] as i32) & mask;
    while (nBs[slot] == PC_FULL) slot = (slot + 1) & mask;
    nBs[slot] = PC_FULL;
    nBsl[slot] = i;
  }
  pc.bucketStates = nBs;
  pc.bucketSlots = nBsl;
  pc.bucketCap = newBCap;
  pc.tombstones = 0;
}

function pcInsertRaw(
  pc: ptr<ProofCache>,
  fpId: i32,
  engId: i32,
  certId: i32,
  kh: u64,
  status: ProofStatus,
  rigor: ProofRigor,
  lo: f64,
  hi: f64,
): ProofKeyId {
  if ((pc.activeCount + pc.tombstones + 1) * 10 >= pc.bucketCap * 7) {
    let nextBCap: i32 = (pc.activeCount * 2 > pc.bucketCap) ? pc.bucketCap * 2 : (pc.bucketCap < 64 ? 64 : pc.bucketCap * 2);
    pcRehash(pc, nextBCap);
  }
  let mask: i32 = pc.bucketCap - 1;
  let slot: i32 = (kh as i32) & mask;
  let firstTomb: i32 = -1;
  while (true) {
    let st: i32 = pc.bucketStates[slot];
    if (st == PC_EMPTY) {
      let targetSlot: i32 = firstTomb >= 0 ? firstTomb : slot;
      if (pc.bucketStates[targetSlot] == PC_TOMB) pc.tombstones = pc.tombstones - 1;
      if (pc.entryCount >= pc.entryCap) pcGrowEntries(pc);
      let idx: i32 = pc.entryCount;
      pc.entryCount = idx + 1;
      pc.fpStrIds[idx] = fpId;
      pc.engineStrIds[idx] = engId;
      pc.certStrIds[idx] = certId;
      pc.keyHashes[idx] = kh;
      pc.statuses[idx] = status as i32;
      pc.rigors[idx] = rigor as i32;
      pc.encLos[idx] = lo;
      pc.encHis[idx] = hi;
      pc.hitCounts[idx] = 0;
      pc.validFlags[idx] = 1;
      pc.bucketStates[targetSlot] = PC_FULL;
      pc.bucketSlots[targetSlot] = idx;
      pc.activeCount = pc.activeCount + 1;
      return idx as ProofKeyId;
    }
    if (st == PC_FULL) {
      let idx: i32 = pc.bucketSlots[slot];
      if (idx >= 0 && pc.keyHashes[idx] == kh && pc.fpStrIds[idx] == fpId && pc.engineStrIds[idx] == engId) {
        pc.certStrIds[idx] = certId;
        pc.statuses[idx] = status as i32;
        pc.rigors[idx] = rigor as i32;
        pc.encLos[idx] = lo;
        pc.encHis[idx] = hi;
        return idx as ProofKeyId;
      }
    } else if (st == PC_TOMB && firstTomb < 0) {
      firstTomb = slot;
    }
    slot = (slot + 1) & mask;
  }
  return (-1) as ProofKeyId;
}

// ============================================================================
// 2. Arithmetic & SI Dimension Expression Arena (shared across Verifier & RegionDecomposer)
// ============================================================================

export enum PolyExprKind {
  Const = 0,
  Var = 1,
  Neg = 2,
  Sqr = 3,
  Sqrt = 4,
  Sin = 5,
  Cos = 6,
  Add = 7,
  Sub = 8,
  Mul = 9,
  Div = 10,
  Pow = 11,
}

export struct PolyglotExprArena {
  internerPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  kinds: ptr<i32>;
  lefts: ptr<i32>;
  rights: ptr<i32>;
  varIds: ptr<i32>;
  constVals: ptr<f64>;

  export fn create(initCap: i32): ptr<PolyglotExprArena> {
    let c: i32 = initCap > 16 ? initCap : 64;
    let a: ptr<PolyglotExprArena> = stdAlloc(sizeof(PolyglotExprArena) as i32) as ptr<PolyglotExprArena>;
    a.internerPtr = stringInternerNew(0, 64, 2048);
    a.nodeCount = 0;
    a.nodeCap = c;
    a.kinds = stdAlloc(c * 4) as ptr<i32>;
    a.lefts = stdAlloc(c * 4) as ptr<i32>;
    a.rights = stdAlloc(c * 4) as ptr<i32>;
    a.varIds = stdAlloc(c * 4) as ptr<i32>;
    a.constVals = stdAlloc(c * 8) as ptr<f64>;
    return a;
  }

  export fn internVar(self: ptr<PolyglotExprArena>, namePtr: usize, nameLen: i32): i32 {
    return stringInternerIntern(self.internerPtr, namePtr, nameLen);
  }

  export fn addConst(self: ptr<PolyglotExprArena>, val: f64): ExprNodeId {
    let id: i32 = peaPush(self, PolyExprKind.Const as i32, -1, -1, -1, val);
    return id as ExprNodeId;
  }

  export fn addVarId(self: ptr<PolyglotExprArena>, varId: i32): ExprNodeId {
    let id: i32 = peaPush(self, PolyExprKind.Var as i32, -1, -1, varId, 0.0);
    return id as ExprNodeId;
  }

  export fn addVar(self: ptr<PolyglotExprArena>, namePtr: usize, nameLen: i32): ExprNodeId {
    let vid: i32 = self.internVar(namePtr, nameLen);
    return self.addVarId(vid);
  }

  export fn addUnary(self: ptr<PolyglotExprArena>, kind: PolyExprKind, child: ExprNodeId): ExprNodeId {
    let id: i32 = peaPush(self, kind as i32, child as i32, -1, -1, 0.0);
    return id as ExprNodeId;
  }

  export fn addBinary(self: ptr<PolyglotExprArena>, kind: PolyExprKind, left: ExprNodeId, right: ExprNodeId): ExprNodeId {
    let id: i32 = peaPush(self, kind as i32, left as i32, right as i32, -1, 0.0);
    return id as ExprNodeId;
  }

  export fn evalPoint(self: ptr<PolyglotExprArena>, id: ExprNodeId, varVals: ptr<f64>, nVars: i32): f64 {
    return peaEvalPoint(self, id as i32, varVals, nVars);
  }

  export fn evalInterval(self: ptr<PolyglotExprArena>, id: ExprNodeId, loArr: ptr<f64>, hiArr: ptr<f64>, nVars: i32): Interval {
    return peaEvalInterval(self, id as i32, loArr, hiArr, nVars);
  }

  export fn parseExpr(self: ptr<PolyglotExprArena>, strPtr: usize, strLen: i32): ExprNodeId {
    let posPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    posPtr[0] = 0;
    let errPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    errPtr[0] = 0;
    let res: i32 = peaParseAddSub(self, strPtr, strLen, posPtr, errPtr);
    peaSkipWs(strPtr, strLen, posPtr);
    if (errPtr[0] != 0 || posPtr[0] < strLen) return (-1) as ExprNodeId;
    return res as ExprNodeId;
  }
}

function peaPush(a: ptr<PolyglotExprArena>, kind: i32, left: i32, right: i32, varId: i32, val: f64): i32 {
  if (a.nodeCount >= a.nodeCap) {
    let nc: i32 = a.nodeCap * 2;
    let nk: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ncVal: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    for (let i: i32 = 0; i < a.nodeCount; i += 1) {
      nk[i] = a.kinds[i];
      nl[i] = a.lefts[i];
      nr[i] = a.rights[i];
      nv[i] = a.varIds[i];
      ncVal[i] = a.constVals[i];
    }
    a.kinds = nk;
    a.lefts = nl;
    a.rights = nr;
    a.varIds = nv;
    a.constVals = ncVal;
    a.nodeCap = nc;
  }
  let idx: i32 = a.nodeCount;
  a.kinds[idx] = kind;
  a.lefts[idx] = left;
  a.rights[idx] = right;
  a.varIds[idx] = varId;
  a.constVals[idx] = val;
  a.nodeCount = idx + 1;
  return idx;
}

@no_gc
fn peaEvalPoint(a: ptr<PolyglotExprArena>, idx: i32, varVals: ptr<f64>, nVars: i32): f64 {
  if (idx < 0 || idx >= a.nodeCount) return 0.0;
  let k: PolyExprKind = a.kinds[idx] as PolyExprKind;
  if (k == PolyExprKind.Const) return a.constVals[idx];
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[idx];
    if (vid >= 0 && vid < nVars) return varVals[vid];
    return 0.0;
  }
  if (k == PolyExprKind.Neg) return -peaEvalPoint(a, a.lefts[idx], varVals, nVars);
  if (k == PolyExprKind.Sqr) {
    let c: f64 = peaEvalPoint(a, a.lefts[idx], varVals, nVars);
    return c * c;
  }
  if (k == PolyExprKind.Sqrt) return sqrtF64(peaEvalPoint(a, a.lefts[idx], varVals, nVars));
  if (k == PolyExprKind.Sin) return sinF64(peaEvalPoint(a, a.lefts[idx], varVals, nVars));
  if (k == PolyExprKind.Cos) return cosF64(peaEvalPoint(a, a.lefts[idx], varVals, nVars));
  if (k == PolyExprKind.Add) return peaEvalPoint(a, a.lefts[idx], varVals, nVars) + peaEvalPoint(a, a.rights[idx], varVals, nVars);
  if (k == PolyExprKind.Sub) return peaEvalPoint(a, a.lefts[idx], varVals, nVars) - peaEvalPoint(a, a.rights[idx], varVals, nVars);
  if (k == PolyExprKind.Mul) return peaEvalPoint(a, a.lefts[idx], varVals, nVars) * peaEvalPoint(a, a.rights[idx], varVals, nVars);
  if (k == PolyExprKind.Div) return peaEvalPoint(a, a.lefts[idx], varVals, nVars) / peaEvalPoint(a, a.rights[idx], varVals, nVars);
  if (k == PolyExprKind.Pow) return powF64(peaEvalPoint(a, a.lefts[idx], varVals, nVars), peaEvalPoint(a, a.rights[idx], varVals, nVars));
  return 0.0;
}

@no_gc
fn peaEvalInterval(a: ptr<PolyglotExprArena>, idx: i32, loArr: ptr<f64>, hiArr: ptr<f64>, nVars: i32): Interval {
  if (idx < 0 || idx >= a.nodeCount) return Interval.entire();
  let k: PolyExprKind = a.kinds[idx] as PolyExprKind;
  if (k == PolyExprKind.Const) return Interval.fromPoint(a.constVals[idx]);
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[idx];
    if (vid >= 0 && vid < nVars) return Interval.fromBounds(loArr[vid], hiArr[vid]);
    return Interval.entire();
  }
  if (k == PolyExprKind.Neg) return peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars).neg();
  if (k == PolyExprKind.Sqr) return peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars).sqr();
  if (k == PolyExprKind.Sqrt) return peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars).sqrt();
  if (k == PolyExprKind.Sin) return peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars).sin();
  if (k == PolyExprKind.Cos) return peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars).cos();
  if (k == PolyExprKind.Add) {
    let l: Interval = peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars);
    let r: Interval = peaEvalInterval(a, a.rights[idx], loArr, hiArr, nVars);
    return l.add(r);
  }
  if (k == PolyExprKind.Sub) {
    let l: Interval = peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars);
    let r: Interval = peaEvalInterval(a, a.rights[idx], loArr, hiArr, nVars);
    return l.sub(r);
  }
  if (k == PolyExprKind.Mul) {
    let l: Interval = peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars);
    let r: Interval = peaEvalInterval(a, a.rights[idx], loArr, hiArr, nVars);
    return l.mul(r);
  }
  if (k == PolyExprKind.Div) {
    let l: Interval = peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars);
    let r: Interval = peaEvalInterval(a, a.rights[idx], loArr, hiArr, nVars);
    return l.div(r);
  }
  if (k == PolyExprKind.Pow) {
    let l: Interval = peaEvalInterval(a, a.lefts[idx], loArr, hiArr, nVars);
    let rIdx: i32 = a.rights[idx];
    if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Const as i32)) {
      let exp: i32 = a.constVals[rIdx] as i32;
      if ((exp as f64) == a.constVals[rIdx] && exp == 2) return l.sqr();
      if ((exp as f64) == a.constVals[rIdx] && exp == 1) return l;
      if ((exp as f64) == a.constVals[rIdx] && exp == 0) return Interval.fromPoint(1.0);
    }
    return Interval.entire();
  }
  return Interval.entire();
}

@no_gc
fn peaEvalIntervalDeriv(
  a: ptr<PolyglotExprArena>,
  idx: i32,
  diffVid: i32,
  loArr: ptr<f64>,
  hiArr: ptr<f64>,
  nVars: i32,
  outDer: ptr<Interval>,
): Interval {
  if (idx < 0 || idx >= a.nodeCount) {
    outDer[0] = Interval.entire();
    return Interval.entire();
  }
  let k: PolyExprKind = a.kinds[idx] as PolyExprKind;
  if (k == PolyExprKind.Const) {
    outDer[0] = Interval.fromPoint(0.0);
    return Interval.fromPoint(a.constVals[idx]);
  }
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[idx];
    outDer[0] = Interval.fromPoint(vid == diffVid ? 1.0 : 0.0);
    if (vid >= 0 && vid < nVars) return Interval.fromBounds(loArr[vid], hiArr[vid]);
    return Interval.entire();
  }
  if (k == PolyExprKind.Neg) {
    let d: ptr<Interval> = outDer;
    let v: Interval = peaEvalIntervalDeriv(a, a.lefts[idx], diffVid, loArr, hiArr, nVars, d);
    d[0] = d[0].neg();
    return v.neg();
  }
  if (k == PolyExprKind.Add || k == PolyExprKind.Sub) {
    let dl: Interval = Interval.fromPoint(0.0);
    let dr: Interval = Interval.fromPoint(0.0);
    let dlPtr: ptr<Interval> = outDer;
    let vl: Interval = peaEvalIntervalDeriv(a, a.lefts[idx], diffVid, loArr, hiArr, nVars, dlPtr);
    dl = dlPtr[0];
    let vr: Interval = peaEvalIntervalDeriv(a, a.rights[idx], diffVid, loArr, hiArr, nVars, dlPtr);
    dr = dlPtr[0];
    if (k == PolyExprKind.Add) {
      outDer[0] = dl.add(dr);
      return vl.add(vr);
    }
    outDer[0] = dl.sub(dr);
    return vl.sub(vr);
  }
  if (k == PolyExprKind.Mul) {
    let dl: Interval = Interval.fromPoint(0.0);
    let dr: Interval = Interval.fromPoint(0.0);
    let vl: Interval = peaEvalIntervalDeriv(a, a.lefts[idx], diffVid, loArr, hiArr, nVars, outDer);
    dl = outDer[0];
    let vr: Interval = peaEvalIntervalDeriv(a, a.rights[idx], diffVid, loArr, hiArr, nVars, outDer);
    dr = outDer[0];
    outDer[0] = dl.mul(vr).add(vl.mul(dr));
    return vl.mul(vr);
  }
  if (k == PolyExprKind.Sqr) {
    let v: Interval = peaEvalIntervalDeriv(a, a.lefts[idx], diffVid, loArr, hiArr, nVars, outDer);
    outDer[0] = Interval.fromPoint(2.0).mul(v).mul(outDer[0]);
    return v.sqr();
  }
  outDer[0] = Interval.entire();
  return peaEvalInterval(a, idx, loArr, hiArr, nVars);
}

@no_gc
fn isExprDigit(c: i32): bool { return c >= 48 && c <= 57; }

@no_gc
fn isExprIdentStart(c: i32): bool {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c == 95 || c == 36;
}

@no_gc
fn isExprIdentPart(c: i32): bool {
  return isExprIdentStart(c) || isExprDigit(c) || c == 46;
}

@no_gc
fn peaSkipWs(p: usize, len: i32, posPtr: ptr<i32>): void {
  let i: i32 = posPtr[0];
  while (i < len) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i += 1;
    else break;
  }
  posPtr[0] = i;
}

function peaParseAddSub(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
  let left: i32 = peaParseMulDiv(a, p, len, posPtr, errPtr);
  if (errPtr[0] != 0) return -1;
  while (true) {
    peaSkipWs(p, len, posPtr);
    let pos: i32 = posPtr[0];
    if (pos >= len) break;
    let c: i32 = load<u8>(p + (pos as usize)) as i32;
    if (c == 43 || c == 45) {
      posPtr[0] = pos + 1;
      let right: i32 = peaParseMulDiv(a, p, len, posPtr, errPtr);
      if (errPtr[0] != 0) return -1;
      let k: i32 = c == 43 ? (PolyExprKind.Add as i32) : (PolyExprKind.Sub as i32);
      left = peaPush(a, k, left, right, -1, 0.0);
    } else {
      break;
    }
  }
  return left;
}

function peaParseMulDiv(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
  let left: i32 = peaParseUnary(a, p, len, posPtr, errPtr);
  if (errPtr[0] != 0) return -1;
  while (true) {
    peaSkipWs(p, len, posPtr);
    let pos: i32 = posPtr[0];
    if (pos >= len) break;
    let c: i32 = load<u8>(p + (pos as usize)) as i32;
    if (c == 42 || c == 47) {
      posPtr[0] = pos + 1;
      let right: i32 = peaParseUnary(a, p, len, posPtr, errPtr);
      if (errPtr[0] != 0) return -1;
      let k: i32 = c == 42 ? (PolyExprKind.Mul as i32) : (PolyExprKind.Div as i32);
      left = peaPush(a, k, left, right, -1, 0.0);
    } else {
      break;
    }
  }
  return left;
}

function peaParseUnary(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
  peaSkipWs(p, len, posPtr);
  let pos: i32 = posPtr[0];
  if (pos < len) {
    let c: i32 = load<u8>(p + (pos as usize)) as i32;
    if (c == 43 || c == 45) {
      posPtr[0] = pos + 1;
      let inner: i32 = peaParseUnary(a, p, len, posPtr, errPtr);
      if (errPtr[0] != 0) return -1;
      if (c == 45) return peaPush(a, PolyExprKind.Neg as i32, inner, -1, -1, 0.0);
      return inner;
    }
  }
  return peaParsePower(a, p, len, posPtr, errPtr);
}

function peaParsePower(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
  let base: i32 = peaParsePrimary(a, p, len, posPtr, errPtr);
  if (errPtr[0] != 0) return -1;
  peaSkipWs(p, len, posPtr);
  let pos: i32 = posPtr[0];
  if (pos < len && (load<u8>(p + (pos as usize)) as i32) == 94) {
    posPtr[0] = pos + 1;
    let exp: i32 = peaParseUnary(a, p, len, posPtr, errPtr);
    if (errPtr[0] != 0) return -1;
    return peaPush(a, PolyExprKind.Pow as i32, base, exp, -1, 0.0);
  }
  return base;
}

function peaParsePrimary(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
  peaSkipWs(p, len, posPtr);
  let pos: i32 = posPtr[0];
  if (pos >= len) {
    errPtr[0] = 1;
    return -1;
  }
  let c: i32 = load<u8>(p + (pos as usize)) as i32;
  if (c == 40) {
    posPtr[0] = pos + 1;
    let inner: i32 = peaParseAddSub(a, p, len, posPtr, errPtr);
    if (errPtr[0] != 0) return -1;
    peaSkipWs(p, len, posPtr);
    let cp: i32 = posPtr[0];
    if (cp >= len || (load<u8>(p + (cp as usize)) as i32) != 41) {
      errPtr[0] = 2;
      return -1;
    }
    posPtr[0] = cp + 1;
    return inner;
  }

  // Numeric literal
  if (isExprDigit(c) || (c == 46 && pos + 1 < len && isExprDigit(load<u8>(p + ((pos + 1) as usize)) as i32))) {
    let i: i32 = pos;
    let intPart: f64 = 0.0;
    while (i < len && isExprDigit(load<u8>(p + (i as usize)) as i32)) {
      intPart = intPart * 10.0 + ((load<u8>(p + (i as usize)) as i32 - 48) as f64);
      i += 1;
    }
    let fracPart: f64 = 0.0;
    let fracScale: f64 = 1.0;
    if (i < len && (load<u8>(p + (i as usize)) as i32) == 46) {
      i += 1;
      while (i < len && isExprDigit(load<u8>(p + (i as usize)) as i32)) {
        fracPart = fracPart * 10.0 + ((load<u8>(p + (i as usize)) as i32 - 48) as f64);
        fracScale = fracScale * 10.0;
        i += 1;
      }
    }
    let val: f64 = intPart + fracPart / fracScale;
    if (i < len) {
      let ec: i32 = load<u8>(p + (i as usize)) as i32;
      if (ec == 101 || ec == 69) {
        i += 1;
        let negExp: bool = false;
        if (i < len) {
          let sc: i32 = load<u8>(p + (i as usize)) as i32;
          if (sc == 45) { negExp = true; i += 1; }
          else if (sc == 43) { i += 1; }
        }
        let expVal: i32 = 0;
        while (i < len && isExprDigit(load<u8>(p + (i as usize)) as i32)) {
          expVal = expVal * 10 + (load<u8>(p + (i as usize)) as i32 - 48);
          i += 1;
        }
        let eFactor: f64 = powF64(10.0, (negExp ? -expVal : expVal) as f64);
        val = val * eFactor;
      }
    }
    posPtr[0] = i;
    return peaPush(a, PolyExprKind.Const as i32, -1, -1, -1, val);
  }

  // Identifier or function call
  if (isExprIdentStart(c)) {
    let start: i32 = pos;
    let i: i32 = pos + 1;
    while (i < len && isExprIdentPart(load<u8>(p + (i as usize)) as i32)) i += 1;
    let idLen: i32 = i - start;
    let idPtr: usize = p + (start as usize);
    posPtr[0] = i;
    peaSkipWs(p, len, posPtr);
    if (posPtr[0] < len && (load<u8>(p + (posPtr[0] as usize)) as i32) == 40) {
      posPtr[0] = posPtr[0] + 1;
      let arg0: i32 = peaParseAddSub(a, p, len, posPtr, errPtr);
      if (errPtr[0] != 0) return -1;
      let arg1: i32 = -1;
      peaSkipWs(p, len, posPtr);
      if (posPtr[0] < len && (load<u8>(p + (posPtr[0] as usize)) as i32) == 44) {
        posPtr[0] = posPtr[0] + 1;
        arg1 = peaParseAddSub(a, p, len, posPtr, errPtr);
        if (errPtr[0] != 0) return -1;
      }
      peaSkipWs(p, len, posPtr);
      if (posPtr[0] >= len || (load<u8>(p + (posPtr[0] as usize)) as i32) != 41) {
        errPtr[0] = 3;
        return -1;
      }
      posPtr[0] = posPtr[0] + 1;
      if (sliceEqIgnoreCase(idPtr, idLen, "sin" as usize, 3)) return peaPush(a, PolyExprKind.Sin as i32, arg0, -1, -1, 0.0);
      if (sliceEqIgnoreCase(idPtr, idLen, "cos" as usize, 3)) return peaPush(a, PolyExprKind.Cos as i32, arg0, -1, -1, 0.0);
      if (sliceEqIgnoreCase(idPtr, idLen, "sqrt" as usize, 4)) return peaPush(a, PolyExprKind.Sqrt as i32, arg0, -1, -1, 0.0);
      if (sliceEqIgnoreCase(idPtr, idLen, "sqr" as usize, 3)) return peaPush(a, PolyExprKind.Sqr as i32, arg0, -1, -1, 0.0);
      if (sliceEqIgnoreCase(idPtr, idLen, "pow" as usize, 3) && arg1 >= 0) return peaPush(a, PolyExprKind.Pow as i32, arg0, arg1, -1, 0.0);
      return arg0;
    }
    let vid: i32 = stringInternerIntern(a.internerPtr, idPtr, idLen);
    return peaPush(a, PolyExprKind.Var as i32, -1, -1, vid, 0.0);
  }

  errPtr[0] = 4;
  return -1;
}

// ============================================================================
// 3. HigherOrderContract & CrossLangContractChecker (cross_language_contracts.ts)
// ============================================================================

export struct HigherOrderContract {
  nameStrId: i32;
  lang: SourceLang;
  internerPtr: usize;

  // Input bounds SoA
  inCount: i32;
  inCap: i32;
  inVarIds: ptr<i32>;
  inLo: ptr<f64>;
  inHi: ptr<f64>;

  // Output bounds & float errors SoA
  outCount: i32;
  outCap: i32;
  outVarIds: ptr<i32>;
  outLo: ptr<f64>;
  outHi: ptr<f64>;
  outMaxFloatErr: ptr<f64>;

  // Relational bounds SoA (varId / exprId, relOp, rhs)
  relCount: i32;
  relCap: i32;
  relExprIds: ptr<i32>;
  relOps: ptr<i32>;
  relRhs: ptr<f64>;

  // Dispatch setpoints & uncertainty box SoA
  spCount: i32;
  spCap: i32;
  spVarIds: ptr<i32>;
  spVals: ptr<f64>;
  spUncLo: ptr<f64>;
  spUncHi: ptr<f64>;

  // Safety margins SoA
  marginCount: i32;
  marginCap: i32;
  marginVarIds: ptr<i32>;
  marginVals: ptr<f64>;

  // Active limits SoA
  limitCount: i32;
  limitCap: i32;
  limitSlacks: ptr<f64>;

  kktGap: f64;
  isCertifiedOptimal: bool;
  isRobustlyFeasible: bool;
  isCertifiedSafe: bool;
  hasCct: bool;
  cctLowerBoundSec: f64;
  hasPassivity: bool;
  passivityMargin: f64;
  proofDigest: i64;

  export fn create(namePtr: usize, nameLen: i32, lang: SourceLang): ptr<HigherOrderContract> {
    let c: ptr<HigherOrderContract> = stdAlloc(sizeof(HigherOrderContract) as i32) as ptr<HigherOrderContract>;
    c.internerPtr = stringInternerNew(0, 64, 2048);
    c.nameStrId = namePtr != 0 && nameLen > 0 ? stringInternerIntern(c.internerPtr, namePtr, nameLen) : -1;
    c.lang = lang;

    let cap: i32 = 32;
    c.inCount = 0;
    c.inCap = cap;
    c.inVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.inLo = stdAlloc(cap * 8) as ptr<f64>;
    c.inHi = stdAlloc(cap * 8) as ptr<f64>;

    c.outCount = 0;
    c.outCap = cap;
    c.outVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.outLo = stdAlloc(cap * 8) as ptr<f64>;
    c.outHi = stdAlloc(cap * 8) as ptr<f64>;
    c.outMaxFloatErr = stdAlloc(cap * 8) as ptr<f64>;

    c.relCount = 0;
    c.relCap = cap;
    c.relExprIds = stdAlloc(cap * 4) as ptr<i32>;
    c.relOps = stdAlloc(cap * 4) as ptr<i32>;
    c.relRhs = stdAlloc(cap * 8) as ptr<f64>;

    c.spCount = 0;
    c.spCap = cap;
    c.spVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.spVals = stdAlloc(cap * 8) as ptr<f64>;
    c.spUncLo = stdAlloc(cap * 8) as ptr<f64>;
    c.spUncHi = stdAlloc(cap * 8) as ptr<f64>;

    c.marginCount = 0;
    c.marginCap = cap;
    c.marginVarIds = stdAlloc(cap * 4) as ptr<i32>;
    c.marginVals = stdAlloc(cap * 8) as ptr<f64>;

    c.limitCount = 0;
    c.limitCap = cap;
    c.limitSlacks = stdAlloc(cap * 8) as ptr<f64>;

    c.kktGap = 0.0;
    c.isCertifiedOptimal = true;
    c.isRobustlyFeasible = true;
    c.isCertifiedSafe = true;
    c.hasCct = false;
    c.cctLowerBoundSec = 0.0;
    c.hasPassivity = false;
    c.passivityMargin = 0.0;
    c.proofDigest = 0 as i64;
    return c;
  }

  export fn addInputBound(self: ptr<HigherOrderContract>, namePtr: usize, nameLen: i32, lo: f64, hi: f64): i32 {
    if (self.inCount >= self.inCap) {
      let nc: i32 = self.inCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.inCount; i += 1) {
        nv[i] = self.inVarIds[i];
        nlo[i] = self.inLo[i];
        nhi[i] = self.inHi[i];
      }
      self.inVarIds = nv;
      self.inLo = nlo;
      self.inHi = nhi;
      self.inCap = nc;
    }
    let idx: i32 = self.inCount;
    self.inVarIds[idx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.inLo[idx] = lo;
    self.inHi[idx] = hi;
    self.inCount = idx + 1;
    return idx;
  }

  export fn addOutputBound(self: ptr<HigherOrderContract>, namePtr: usize, nameLen: i32, lo: f64, hi: f64, maxFloatErr: f64): i32 {
    if (self.outCount >= self.outCap) {
      let nc: i32 = self.outCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nfe: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.outCount; i += 1) {
        nv[i] = self.outVarIds[i];
        nlo[i] = self.outLo[i];
        nhi[i] = self.outHi[i];
        nfe[i] = self.outMaxFloatErr[i];
      }
      self.outVarIds = nv;
      self.outLo = nlo;
      self.outHi = nhi;
      self.outMaxFloatErr = nfe;
      self.outCap = nc;
    }
    let idx: i32 = self.outCount;
    self.outVarIds[idx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.outLo[idx] = lo;
    self.outHi[idx] = hi;
    self.outMaxFloatErr[idx] = maxFloatErr;
    self.outCount = idx + 1;
    return idx;
  }

  export fn addRelationalBound(self: ptr<HigherOrderContract>, exprId: ExprNodeId, op: ContractRelOp, rhs: f64): i32 {
    if (self.relCount >= self.relCap) {
      let nc: i32 = self.relCap * 2;
      let ne: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nr: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.relCount; i += 1) {
        ne[i] = self.relExprIds[i];
        no[i] = self.relOps[i];
        nr[i] = self.relRhs[i];
      }
      self.relExprIds = ne;
      self.relOps = no;
      self.relRhs = nr;
      self.relCap = nc;
    }
    let idx: i32 = self.relCount;
    self.relExprIds[idx] = exprId as i32;
    self.relOps[idx] = op as i32;
    self.relRhs[idx] = rhs;
    self.relCount = idx + 1;
    return idx;
  }

  export fn addSetpoint(self: ptr<HigherOrderContract>, namePtr: usize, nameLen: i32, val: f64, uncLo: f64, uncHi: f64): i32 {
    if (self.spCount >= self.spCap) {
      let nc: i32 = self.spCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nsp: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhi: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.spCount; i += 1) {
        nv[i] = self.spVarIds[i];
        nsp[i] = self.spVals[i];
        nlo[i] = self.spUncLo[i];
        nhi[i] = self.spUncHi[i];
      }
      self.spVarIds = nv;
      self.spVals = nsp;
      self.spUncLo = nlo;
      self.spUncHi = nhi;
      self.spCap = nc;
    }
    let idx: i32 = self.spCount;
    self.spVarIds[idx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.spVals[idx] = val;
    self.spUncLo[idx] = uncLo;
    self.spUncHi[idx] = uncHi;
    self.spCount = idx + 1;
    return idx;
  }

  export fn addSafetyMargin(self: ptr<HigherOrderContract>, namePtr: usize, nameLen: i32, marginVal: f64): i32 {
    if (self.marginCount >= self.marginCap) {
      let nc: i32 = self.marginCap * 2;
      let nv: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nm: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.marginCount; i += 1) {
        nv[i] = self.marginVarIds[i];
        nm[i] = self.marginVals[i];
      }
      self.marginVarIds = nv;
      self.marginVals = nm;
      self.marginCap = nc;
    }
    let idx: i32 = self.marginCount;
    self.marginVarIds[idx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.marginVals[idx] = marginVal;
    self.marginCount = idx + 1;
    return idx;
  }

  export fn addActiveLimitSlack(self: ptr<HigherOrderContract>, slack: f64): i32 {
    if (self.limitCount >= self.limitCap) {
      let nc: i32 = self.limitCap * 2;
      let ns: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.limitCount; i += 1) ns[i] = self.limitSlacks[i];
      self.limitSlacks = ns;
      self.limitCap = nc;
    }
    let idx: i32 = self.limitCount;
    self.limitSlacks[idx] = slack;
    self.limitCount = idx + 1;
    return idx;
  }

  export fn setDispatchMetrics(self: ptr<HigherOrderContract>, kktGap: f64, isOptimal: bool, isRobustFeasible: bool): void {
    self.kktGap = kktGap;
    self.isCertifiedOptimal = isOptimal;
    self.isRobustlyFeasible = isRobustFeasible;
  }

  export fn setPlantMetrics(self: ptr<HigherOrderContract>, isSafe: bool, hasCct: bool, cctSec: f64, hasPassivity: bool, passivityMargin: f64): void {
    self.isCertifiedSafe = isSafe;
    self.hasCct = hasCct;
    self.cctLowerBoundSec = cctSec;
    self.hasPassivity = hasPassivity;
    self.passivityMargin = passivityMargin;
  }

  export fn computeDigest(self: ptr<HigherOrderContract>): u64 {
    let h: u64 = 14695981039346656037 as u64;
    h = fnv1aMixU64(h, self.lang as u64);
    h = fnv1aMixF64(h, self.kktGap);
    for (let i: i32 = 0; i < self.inCount; i += 1) {
      h = fnv1aMixF64(h, self.inLo[i]);
      h = fnv1aMixF64(h, self.inHi[i]);
    }
    for (let i: i32 = 0; i < self.outCount; i += 1) {
      h = fnv1aMixF64(h, self.outLo[i]);
      h = fnv1aMixF64(h, self.outHi[i]);
      h = fnv1aMixF64(h, self.outMaxFloatErr[i]);
    }
    self.proofDigest = h as i64;
    return h;
  }

  export fn inputCount(self: ptr<HigherOrderContract>): i32 { return self.inCount; }
  export fn outputCount(self: ptr<HigherOrderContract>): i32 { return self.outCount; }
}

fn contractFindInputByName(c: ptr<HigherOrderContract>, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < c.inCount; i += 1) {
    let vid: i32 = c.inVarIds[i];
    if (stdSliceEq(stringInternerPtr(c.internerPtr, vid), stringInternerLen(c.internerPtr, vid), ptr, len)) {
      return i;
    }
  }
  return -1;
}

export struct CrossLangContractChecker {
  violCount: i32;
  violCap: i32;
  violCodes: ptr<i32>;
  violVars: ptr<i32>;
  violActual: ptr<f64>;
  lastStatus: CoVerifyStatus;
  lastDigest: i64;
  lastDrift: f64;
  cachePtr: ptr<ProofCache>;

  export fn create(): ptr<CrossLangContractChecker> {
    let cc: ptr<CrossLangContractChecker> = stdAlloc(sizeof(CrossLangContractChecker) as i32) as ptr<CrossLangContractChecker>;
    let cap: i32 = 64;
    cc.violCount = 0;
    cc.violCap = cap;
    cc.violCodes = stdAlloc(cap * 4) as ptr<i32>;
    cc.violVars = stdAlloc(cap * 4) as ptr<i32>;
    cc.violActual = stdAlloc(cap * 8) as ptr<f64>;
    cc.lastStatus = CoVerifyStatus.CertifiedSafe;
    cc.lastDigest = 0 as i64;
    cc.lastDrift = 0.0;
    cc.cachePtr = ProofCache.create(32);
    return cc;
  }

  export fn violationCount(self: ptr<CrossLangContractChecker>): i32 { return self.violCount; }
  export fn violationCode(self: ptr<CrossLangContractChecker>, i: i32): ViolationCode {
    if (i < 0 || i >= self.violCount) return ViolationCode.None;
    return self.violCodes[i] as ViolationCode;
  }
  export fn status(self: ptr<CrossLangContractChecker>): CoVerifyStatus { return self.lastStatus; }
  export fn digest(self: ptr<CrossLangContractChecker>): u64 { return self.lastDigest as u64; }

  export fn verifyDispatchPhysicsSafety(
    self: ptr<CrossLangContractChecker>,
    dispatch: ptr<HigherOrderContract>,
    plant: ptr<HigherOrderContract>,
    strictBounds: bool,
    additiveUncertainty: bool,
    maxKktGap: f64,
    minSafetyMargin: f64,
    minCctSec: f64,
    minPassivityMargin: f64,
  ): CoVerifyStatus {
    self.violCount = 0;

    if (!dispatch.isCertifiedOptimal) ccPushViol(self, ViolationCode.DispatchNotOptimal, -1, 0.0);
    if (!dispatch.isRobustlyFeasible) ccPushViol(self, ViolationCode.DispatchNotFeasible, -1, 0.0);
    if (!isFiniteF64(dispatch.kktGap) || dispatch.kktGap < 0.0 || (maxKktGap >= 0.0 && dispatch.kktGap > maxKktGap)) {
      ccPushViol(self, ViolationCode.KktGapExceeded, -1, dispatch.kktGap);
    }
    for (let i: i32 = 0; i < dispatch.limitCount; i += 1) {
      let sl: f64 = dispatch.limitSlacks[i];
      if (!isFiniteF64(sl) || sl < 0.0) ccPushViol(self, ViolationCode.ActiveLimitViolation, i, sl);
    }
    if (!plant.isCertifiedSafe) ccPushViol(self, ViolationCode.PlantNotSafe, -1, 0.0);

    for (let i: i32 = 0; i < dispatch.spCount; i += 1) {
      let vid: i32 = dispatch.spVarIds[i];
      let vPtr: usize = stringInternerPtr(dispatch.internerPtr, vid);
      let vLen: i32 = stringInternerLen(dispatch.internerPtr, vid);
      let sp: f64 = dispatch.spVals[i];
      let uLo: f64 = dispatch.spUncLo[i];
      let uHi: f64 = dispatch.spUncHi[i];
      if (!isFiniteF64(sp) || !isFiniteF64(uLo) || !isFiniteF64(uHi) || uLo > uHi) {
        ccPushViol(self, ViolationCode.StateBoundViolation, vid, sp);
        continue;
      }

      let encl: Interval = Interval.fromPoint(sp);
      if (additiveUncertainty) {
        let spIv: Interval = Interval.fromBounds(addDown(sp, 0.0), addUp(sp, 0.0));
        let uncIv: Interval = Interval.fromBounds(uLo, uHi);
        encl = spIv.add(uncIv);
      } else {
        encl = Interval.fromBounds(fmin(sp, uLo), fmax(sp, uHi));
      }

      let pIdx: i32 = contractFindInputByName(plant, vPtr, vLen);
      if (pIdx < 0) {
        ccPushViol(self, ViolationCode.MissingStateBound, vid, encl.lo);
        continue;
      }
      let bLo: f64 = plant.inLo[pIdx];
      let bHi: f64 = plant.inHi[pIdx];
      if (!isFiniteF64(bLo) || !isFiniteF64(bHi) || bLo > bHi) {
        ccPushViol(self, ViolationCode.StateBoundViolation, vid, bLo);
        continue;
      }

      let violated: bool = strictBounds ? (encl.lo <= bLo || encl.hi >= bHi) : (encl.lo < bLo || encl.hi > bHi);
      if (violated) {
        ccPushViol(self, ViolationCode.StateBoundViolation, vid, encl.lo <= bLo ? encl.lo : encl.hi);
      }
    }

    for (let i: i32 = 0; i < plant.marginCount; i += 1) {
      let mv: f64 = plant.marginVals[i];
      let failed: bool = !isFiniteF64(mv) || (minSafetyMargin > 0.0 ? mv < minSafetyMargin : mv <= 0.0);
      if (failed) ccPushViol(self, ViolationCode.SafetyMarginViolation, plant.marginVarIds[i], mv);
    }

    if (minCctSec > 0.0) {
      if (!plant.hasCct || !isFiniteF64(plant.cctLowerBoundSec) || plant.cctLowerBoundSec < minCctSec) {
        ccPushViol(self, ViolationCode.CctViolation, -1, plant.cctLowerBoundSec);
      }
    } else if (plant.hasCct && (!isFiniteF64(plant.cctLowerBoundSec) || plant.cctLowerBoundSec <= 0.0)) {
      ccPushViol(self, ViolationCode.CctViolation, -1, plant.cctLowerBoundSec);
    }

    if (minPassivityMargin > 0.0) {
      if (!plant.hasPassivity || !isFiniteF64(plant.passivityMargin) || plant.passivityMargin < minPassivityMargin) {
        ccPushViol(self, ViolationCode.PassivityViolation, -1, plant.passivityMargin);
      }
    } else if (plant.hasPassivity && (!isFiniteF64(plant.passivityMargin) || plant.passivityMargin <= 0.0)) {
      ccPushViol(self, ViolationCode.PassivityViolation, -1, plant.passivityMargin);
    }

    let d1: u64 = dispatch.computeDigest();
    let d2: u64 = plant.computeDigest();
    self.lastDigest = fnv1aMixU64(d1, d2) as i64;
    self.lastStatus = self.violCount == 0 ? CoVerifyStatus.CertifiedSafe : CoVerifyStatus.Violated;
    return self.lastStatus;
  }

  export fn verifyExternalRoutineEquivalence(
    self: ptr<CrossLangContractChecker>,
    contract: ptr<HigherOrderContract>,
    arena: ptr<PolyglotExprArena>,
    refExpr: ExprNodeId,
    tgtExpr: ExprNodeId,
    epsilon: f64,
    maxSubdivs: i32,
  ): CoVerifyStatus {
    self.violCount = 0;
    self.lastDrift = 0.0;
    if (!contract.isCertifiedSafe) {
      ccPushViol(self, ViolationCode.ContractNotSafe, -1, 0.0);
    }
    for (let i: i32 = 0; i < contract.outCount; i += 1) {
      let fe: f64 = contract.outMaxFloatErr[i];
      if (isFiniteF64(fe) && fe > epsilon) {
        ccPushViol(self, ViolationCode.FloatErrorExceedsEpsilon, contract.outVarIds[i], fe);
      }
    }

    let nVars: i32 = contract.inCount;
    let mark: usize = stdArenaMark();
    let loArr: ptr<f64> = stdAlloc((nVars > 0 ? nVars : 1) * 8) as ptr<f64>;
    let hiArr: ptr<f64> = stdAlloc((nVars > 0 ? nVars : 1) * 8) as ptr<f64>;
    let ptArr: ptr<f64> = stdAlloc((nVars > 0 ? nVars : 1) * 8) as ptr<f64>;
    let varMapIds: ptr<i32> = stdAlloc((nVars > 0 ? nVars : 1) * 4) as ptr<i32>;

    // Align contract input variable IDs into arena interner
    let maxArenaVid: i32 = 0;
    for (let i: i32 = 0; i < nVars; i += 1) {
      let cVid: i32 = contract.inVarIds[i];
      let aVid: i32 = arena.internVar(stringInternerPtr(contract.internerPtr, cVid), stringInternerLen(contract.internerPtr, cVid));
      varMapIds[i] = aVid;
      if (aVid + 1 > maxArenaVid) maxArenaVid = aVid + 1;
    }
    let dimV: i32 = maxArenaVid > 0 ? maxArenaVid : 1;
    let dLo: ptr<f64> = stdAlloc(dimV * 8) as ptr<f64>;
    let dHi: ptr<f64> = stdAlloc(dimV * 8) as ptr<f64>;
    let dPt: ptr<f64> = stdAlloc(dimV * 8) as ptr<f64>;
    for (let i: i32 = 0; i < dimV; i += 1) {
      dLo[i] = -1000.0;
      dHi[i] = 1000.0;
      dPt[i] = 0.0;
    }
    for (let i: i32 = 0; i < nVars; i += 1) {
      let aVid: i32 = varMapIds[i];
      dLo[aVid] = contract.inLo[i];
      dHi[aVid] = contract.inHi[i];
      loArr[i] = contract.inLo[i];
      hiArr[i] = contract.inHi[i];
    }

    // Check relational bounds for interval consistency
    for (let i: i32 = 0; i < contract.relCount; i += 1) {
      let rEid: ExprNodeId = contract.relExprIds[i] as ExprNodeId;
      let op: ContractRelOp = contract.relOps[i] as ContractRelOp;
      let rhs: f64 = contract.relRhs[i];
      let iv: Interval = arena.evalInterval(rEid, dLo, dHi, dimV);
      let bad: bool = false;
      match (op) {
        RelLe => { bad = iv.lo > rhs; },
        RelGe => { bad = iv.hi < rhs; },
        RelEq => { bad = iv.hi < rhs || iv.lo > rhs; },
        _ => { bad = false; }
      }
      if (bad) ccPushViol(self, ViolationCode.RelationalBoundInconsistent, i, iv.lo);
    }

    // Branch-and-bound equivalence verification
    let driftOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
    driftOut[0] = 0.0;
    let drBuf: ptr<Interval> = stdAlloc(sizeof(Interval) as i32) as ptr<Interval>;
    let dtBuf: ptr<Interval> = stdAlloc(sizeof(Interval) as i32) as ptr<Interval>;
    let eqStat: CoVerifyStatus = verifyKernelEquivRec(arena, refExpr, tgtExpr, varMapIds, nVars, dLo, dHi, dPt, dimV, epsilon, 0, maxSubdivs > 0 ? maxSubdivs : 64, driftOut, drBuf, dtBuf);
    self.lastDrift = driftOut[0];
    if (eqStat == CoVerifyStatus.RelationalDrift) {
      ccPushViol(self, ViolationCode.RelationalDrift, -1, self.lastDrift);
    }

    stdArenaReset(mark);
    self.lastDigest = contract.computeDigest() as i64;
    if (self.violCount > 0) {
      let hasDrift: bool = false;
      for (let i: i32 = 0; i < self.violCount; i += 1) {
        if (self.violCodes[i] == (ViolationCode.RelationalDrift as i32) || self.violCodes[i] == (ViolationCode.FloatErrorExceedsEpsilon as i32)) {
          hasDrift = true;
          break;
        }
      }
      self.lastStatus = hasDrift ? CoVerifyStatus.RelationalDrift : CoVerifyStatus.Violated;
    } else {
      self.lastStatus = eqStat;
    }
    return self.lastStatus;
  }
}

function ccPushViol(cc: ptr<CrossLangContractChecker>, code: ViolationCode, varId: i32, actual: f64): void {
  if (cc.violCount >= cc.violCap) {
    let nc: i32 = cc.violCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nVa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nAc: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    for (let i: i32 = 0; i < cc.violCount; i += 1) {
      nCo[i] = cc.violCodes[i];
      nVa[i] = cc.violVars[i];
      nAc[i] = cc.violActual[i];
    }
    cc.violCodes = nCo;
    cc.violVars = nVa;
    cc.violActual = nAc;
    cc.violCap = nc;
  }
  let idx: i32 = cc.violCount;
  cc.violCodes[idx] = code as i32;
  cc.violVars[idx] = varId;
  cc.violActual[idx] = actual;
  cc.violCount = idx + 1;
}

@no_gc
function verifyKernelEquivRec(
  arena: ptr<PolyglotExprArena>,
  refExpr: ExprNodeId,
  tgtExpr: ExprNodeId,
  varIds: ptr<i32>,
  nVars: i32,
  dLo: ptr<f64>,
  dHi: ptr<f64>,
  dPt: ptr<f64>,
  dimV: i32,
  epsilon: f64,
  depth: i32,
  maxDepth: i32,
  driftOut: ptr<f64>,
  drBuf: ptr<Interval>,
  dtBuf: ptr<Interval>,
): CoVerifyStatus {
  // Check midpoint & corners
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vid: i32 = varIds[i];
    dPt[vid] = 0.5 * (dLo[vid] + dHi[vid]);
  }
  let rMid: f64 = arena.evalPoint(refExpr, dPt, dimV);
  let tMid: f64 = arena.evalPoint(tgtExpr, dPt, dimV);
  let diffMid: f64 = fabs(rMid - tMid);
  if (isFiniteF64(diffMid) && diffMid > epsilon) {
    driftOut[0] = diffMid;
    return CoVerifyStatus.RelationalDrift;
  }

  let rIv: Interval = arena.evalInterval(refExpr, dLo, dHi, dimV);
  let tIv: Interval = arena.evalInterval(tgtExpr, dLo, dHi, dimV);
  let diffIv: Interval = rIv.sub(tIv);

  // Mean-Value / Centered-Form tightening via forward interval AD to eliminate dependency blowup
  let centeredIv: Interval = Interval.fromPoint(rMid - tMid);
  let centeredOk: bool = true;
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vid: i32 = varIds[i];
    peaEvalIntervalDeriv(arena, refExpr as i32, vid, dLo, dHi, dimV, drBuf);
    peaEvalIntervalDeriv(arena, tgtExpr as i32, vid, dLo, dHi, dimV, dtBuf);
    let dSlope: Interval = drBuf[0].sub(dtBuf[0]);
    if (!dSlope.isFinite()) {
      centeredOk = false;
      break;
    }
    let dx: Interval = Interval.fromBounds(dLo[vid], dHi[vid]).sub(Interval.fromPoint(dPt[vid]));
    centeredIv = centeredIv.add(dSlope.mul(dx));
  }
  if (centeredOk) {
    diffIv = diffIv.intersect(centeredIv);
  }
  let absDiffIv: Interval = diffIv.abs();
  if (absDiffIv.hi <= epsilon) {
    return CoVerifyStatus.CertifiedSafe;
  }
  if (absDiffIv.lo > epsilon) {
    driftOut[0] = absDiffIv.lo;
    return CoVerifyStatus.RelationalDrift;
  }
  if (depth >= 8 || depth >= maxDepth || nVars <= 0) {
    // Check endpoints
    for (let i: i32 = 0; i < nVars; i += 1) {
      let vid: i32 = varIds[i];
      dPt[vid] = dLo[vid];
      let dL: f64 = fabs(arena.evalPoint(refExpr, dPt, dimV) - arena.evalPoint(tgtExpr, dPt, dimV));
      if (dL > epsilon) { driftOut[0] = dL; return CoVerifyStatus.RelationalDrift; }
      dPt[vid] = dHi[vid];
      let dH: f64 = fabs(arena.evalPoint(refExpr, dPt, dimV) - arena.evalPoint(tgtExpr, dPt, dimV));
      if (dH > epsilon) { driftOut[0] = dH; return CoVerifyStatus.RelationalDrift; }
      dPt[vid] = 0.5 * (dLo[vid] + dHi[vid]);
    }
    return CoVerifyStatus.Unknown;
  }

  // Split widest variable box
  let bestIdx: i32 = 0;
  let bestW: f64 = -1.0;
  for (let i: i32 = 0; i < nVars; i += 1) {
    let vid: i32 = varIds[i];
    let w: f64 = dHi[vid] - dLo[vid];
    if (w > bestW) { bestW = w; bestIdx = i; }
  }
  if (bestW <= 1e-12) return CoVerifyStatus.Unknown;
  let splitVid: i32 = varIds[bestIdx];
  let origLo: f64 = dLo[splitVid];
  let origHi: f64 = dHi[splitVid];
  let mid: f64 = 0.5 * (origLo + origHi);

  dHi[splitVid] = mid;
  let s1: CoVerifyStatus = verifyKernelEquivRec(arena, refExpr, tgtExpr, varIds, nVars, dLo, dHi, dPt, dimV, epsilon, depth + 1, maxDepth, driftOut, drBuf, dtBuf);
  dHi[splitVid] = origHi;
  if (s1 == CoVerifyStatus.RelationalDrift) return s1;

  dLo[splitVid] = mid;
  let s2: CoVerifyStatus = verifyKernelEquivRec(arena, refExpr, tgtExpr, varIds, nVars, dLo, dHi, dPt, dimV, epsilon, depth + 1, maxDepth, driftOut, drBuf, dtBuf);
  dLo[splitVid] = origLo;
  if (s2 == CoVerifyStatus.RelationalDrift) return s2;
  if (s1 == CoVerifyStatus.Unknown || s2 == CoVerifyStatus.Unknown) return CoVerifyStatus.Unknown;
  return CoVerifyStatus.CertifiedSafe;
}

// ============================================================================
// 4. PolyglotHigherVerifier (polyglot_higher_verifier.ts)
// ============================================================================

export struct DimensionVec {
  e0: f64; // L (m)
  e1: f64; // M (kg)
  e2: f64; // T (s)
  e3: f64; // I (A)
  e4: f64; // Theta (K)
  e5: f64; // N (mol)
  e6: f64; // J (cd)

  export fn dimensionless(): DimensionVec {
    return DimensionVec { e0: 0.0, e1: 0.0, e2: 0.0, e3: 0.0, e4: 0.0, e5: 0.0, e6: 0.0 };
  }

  export fn make(l: f64, m: f64, t: f64, i: f64, th: f64, n: f64, j: f64): DimensionVec {
    return DimensionVec { e0: l, e1: m, e2: t, e3: i, e4: th, e5: n, e6: j };
  }

  export fn equals(self: DimensionVec, other: DimensionVec): bool {
    return fabs(self.e0 - other.e0) < 1e-12 &&
      fabs(self.e1 - other.e1) < 1e-12 &&
      fabs(self.e2 - other.e2) < 1e-12 &&
      fabs(self.e3 - other.e3) < 1e-12 &&
      fabs(self.e4 - other.e4) < 1e-12 &&
      fabs(self.e5 - other.e5) < 1e-12 &&
      fabs(self.e6 - other.e6) < 1e-12;
  }

  export fn mul(self: DimensionVec, other: DimensionVec): DimensionVec {
    return DimensionVec.make(
      self.e0 + other.e0, self.e1 + other.e1, self.e2 + other.e2,
      self.e3 + other.e3, self.e4 + other.e4, self.e5 + other.e5, self.e6 + other.e6
    );
  }

  export fn div(self: DimensionVec, other: DimensionVec): DimensionVec {
    return DimensionVec.make(
      self.e0 - other.e0, self.e1 - other.e1, self.e2 - other.e2,
      self.e3 - other.e3, self.e4 - other.e4, self.e5 - other.e5, self.e6 - other.e6
    );
  }

  export fn scale(self: DimensionVec, f: f64): DimensionVec {
    return DimensionVec.make(
      self.e0 * f, self.e1 * f, self.e2 * f,
      self.e3 * f, self.e4 * f, self.e5 * f, self.e6 * f
    );
  }
}

@no_gc
fn lookupAtomicDimension(p: usize, len: i32, outOk: ptr<u8>): DimensionVec {
  outOk[0] = 1;
  if (stdSliceEq(p, len, "1" as usize, 1) || stdSliceEq(p, len, "rad" as usize, 3)) return DimensionVec.dimensionless();
  if (stdSliceEq(p, len, "m" as usize, 1) || stdSliceEq(p, len, "mm" as usize, 2) || stdSliceEq(p, len, "cm" as usize, 2) || stdSliceEq(p, len, "km" as usize, 2)) return DimensionVec.make(1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "kg" as usize, 2) || stdSliceEq(p, len, "g" as usize, 1) || stdSliceEq(p, len, "mg" as usize, 2)) return DimensionVec.make(0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "s" as usize, 1) || stdSliceEq(p, len, "ms" as usize, 2) || stdSliceEq(p, len, "min" as usize, 3) || stdSliceEq(p, len, "h" as usize, 1)) return DimensionVec.make(0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "A" as usize, 1) || stdSliceEq(p, len, "mA" as usize, 2)) return DimensionVec.make(0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "K" as usize, 1) || stdSliceEq(p, len, "degC" as usize, 4)) return DimensionVec.make(0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "mol" as usize, 3)) return DimensionVec.make(0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0);
  if (stdSliceEq(p, len, "cd" as usize, 2)) return DimensionVec.make(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0);
  if (stdSliceEq(p, len, "Hz" as usize, 2) || stdSliceEq(p, len, "kHz" as usize, 3) || stdSliceEq(p, len, "MHz" as usize, 3)) return DimensionVec.make(0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "N" as usize, 1) || stdSliceEq(p, len, "kN" as usize, 2)) return DimensionVec.make(1.0, 1.0, -2.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "Pa" as usize, 2) || stdSliceEq(p, len, "kPa" as usize, 3) || stdSliceEq(p, len, "MPa" as usize, 3) || stdSliceEq(p, len, "bar" as usize, 3)) return DimensionVec.make(-1.0, 1.0, -2.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "J" as usize, 1) || stdSliceEq(p, len, "kJ" as usize, 2) || stdSliceEq(p, len, "MJ" as usize, 2)) return DimensionVec.make(2.0, 1.0, -2.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "W" as usize, 1) || stdSliceEq(p, len, "kW" as usize, 2) || stdSliceEq(p, len, "MW" as usize, 2)) return DimensionVec.make(2.0, 1.0, -3.0, 0.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "V" as usize, 1) || stdSliceEq(p, len, "kV" as usize, 2) || stdSliceEq(p, len, "mV" as usize, 2)) return DimensionVec.make(2.0, 1.0, -3.0, -1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "Ohm" as usize, 3) || stdSliceEq(p, len, "ohm" as usize, 3)) return DimensionVec.make(2.0, 1.0, -3.0, -2.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "F" as usize, 1)) return DimensionVec.make(-2.0, -1.0, 4.0, 2.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "H" as usize, 1)) return DimensionVec.make(2.0, 1.0, -2.0, -2.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "C" as usize, 1)) return DimensionVec.make(0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "T" as usize, 1)) return DimensionVec.make(0.0, 1.0, -2.0, -1.0, 0.0, 0.0, 0.0);
  if (stdSliceEq(p, len, "Wb" as usize, 2)) return DimensionVec.make(2.0, 1.0, -2.0, -1.0, 0.0, 0.0, 0.0);
  outOk[0] = 0;
  return DimensionVec.dimensionless();
}

export struct PolyglotHigherVerifier {
  exprArena: ptr<PolyglotExprArena>;
  checker: ptr<CrossLangContractChecker>;
  pool: ptr<ScratchPool>;

  // Variable dimensions SoA
  varDimSet: ptr<u8>;
  varDims: ptr<DimensionVec>;
  varDimCap: i32;

  // Dimensional mismatch diagnostics SoA
  mismatchCountVal: i32;
  mismatchCap: i32;
  mismatchCodes: ptr<i32>;
  mismatchLines: ptr<i32>;

  lastEqStatus: CoVerifyStatus;
  lastClosedLoopSafe: bool;
  lastDigest: i64;

  export fn create(pool: ptr<ScratchPool>): ptr<PolyglotHigherVerifier> {
    let v: ptr<PolyglotHigherVerifier> = stdAlloc(sizeof(PolyglotHigherVerifier) as i32) as ptr<PolyglotHigherVerifier>;
    v.exprArena = PolyglotExprArena.create(128);
    v.checker = CrossLangContractChecker.create();
    v.pool = (pool as usize) != 0 ? pool : scratchPoolNew(4096);

    let dCap: i32 = 128;
    v.varDimCap = dCap;
    v.varDimSet = stdAlloc(dCap) as ptr<u8>;
    v.varDims = stdAlloc(dCap * (sizeof(DimensionVec) as i32)) as ptr<DimensionVec>;
    for (let i: i32 = 0; i < dCap; i += 1) v.varDimSet[i] = 0;

    v.mismatchCountVal = 0;
    v.mismatchCap = 64;
    v.mismatchCodes = stdAlloc(64 * 4) as ptr<i32>;
    v.mismatchLines = stdAlloc(64 * 4) as ptr<i32>;
    v.lastEqStatus = CoVerifyStatus.CertifiedSafe;
    v.lastClosedLoopSafe = true;
    v.lastDigest = 0 as i64;
    return v;
  }

  export fn parseUnitDimension(self: ptr<PolyglotHigherVerifier>, unitPtr: usize, unitLen: i32, outOk: ptr<u8>): DimensionVec {
    if (unitPtr == 0 || unitLen <= 0) {
      outOk[0] = 1;
      return DimensionVec.dimensionless();
    }
    let direct: DimensionVec = lookupAtomicDimension(unitPtr, unitLen, outOk);
    if (outOk[0] != 0) return direct;
    let eid: ExprNodeId = self.exprArena.parseExpr(unitPtr, unitLen);
    if ((eid as i32) < 0) {
      outOk[0] = 0;
      return DimensionVec.dimensionless();
    }
    return phvEvalUnitAst(self, eid as i32, outOk);
  }

  export fn setVarDimension(self: ptr<PolyglotHigherVerifier>, namePtr: usize, nameLen: i32, dim: DimensionVec): i32 {
    let vid: i32 = self.exprArena.internVar(namePtr, nameLen);
    phvEnsureDimCap(self, vid + 1);
    self.varDimSet[vid] = 1;
    self.varDims[vid] = dim;
    return vid;
  }

  export fn setVarUnitStr(self: ptr<PolyglotHigherVerifier>, namePtr: usize, nameLen: i32, unitPtr: usize, unitLen: i32): bool {
    let okPtr: ptr<u8> = stdAlloc(4) as ptr<u8>;
    let dim: DimensionVec = self.parseUnitDimension(unitPtr, unitLen, okPtr);
    if (okPtr[0] == 0) {
      phvPushMismatch(self, ViolationCode.DimUnknownUnit, 0);
      return false;
    }
    self.setVarDimension(namePtr, nameLen, dim);
    return true;
  }

  export fn verifyDimensionalEquation(self: ptr<PolyglotHigherVerifier>, targetPtr: usize, targetLen: i32, exprPtr: usize, exprLen: i32, line: i32): bool {
    let eid: ExprNodeId = self.exprArena.parseExpr(exprPtr, exprLen);
    if ((eid as i32) < 0) {
      phvPushMismatch(self, ViolationCode.DimParseError, line);
      return false;
    }
    let okPtr: ptr<u8> = stdAlloc(4) as ptr<u8>;
    let rhsDim: DimensionVec = phvInferExprDim(self, eid as i32, line, okPtr);
    if (okPtr[0] == 0) return false;

    let tid: i32 = self.exprArena.internVar(targetPtr, targetLen);
    phvEnsureDimCap(self, tid + 1);
    if (self.varDimSet[tid] != 0) {
      if (!self.varDims[tid].equals(rhsDim)) {
        phvPushMismatch(self, ViolationCode.DimMismatch, line);
        return false;
      }
    } else {
      self.varDimSet[tid] = 1;
      self.varDims[tid] = rhsDim;
    }
    return true;
  }

  export fn verifyKernelEquivalence(
    self: ptr<PolyglotHigherVerifier>,
    refExpr: ExprNodeId,
    tgtExpr: ExprNodeId,
    varIds: ptr<i32>,
    loArr: ptr<f64>,
    hiArr: ptr<f64>,
    nVars: i32,
    epsilon: f64,
    maxSubdivs: i32,
  ): CoVerifyStatus {
    let maxVid: i32 = 0;
    for (let i: i32 = 0; i < nVars; i += 1) {
      if (varIds[i] + 1 > maxVid) maxVid = varIds[i] + 1;
    }
    let dimV: i32 = maxVid > 0 ? maxVid : 1;
    let stat: CoVerifyStatus = CoVerifyStatus.Unknown;
    with (scratchScope(self.pool)) {
      let dLo: ptr<f64> = self.pool.allocF64(dimV);
      let dHi: ptr<f64> = self.pool.allocF64(dimV);
      let dPt: ptr<f64> = self.pool.allocF64(dimV);
      let driftOut: ptr<f64> = self.pool.allocF64(1);
      driftOut[0] = 0.0;
      let drBuf: ptr<Interval> = self.pool.allocBytes(sizeof(Interval) as i32) as ptr<Interval>;
      let dtBuf: ptr<Interval> = self.pool.allocBytes(sizeof(Interval) as i32) as ptr<Interval>;
      for (let i: i32 = 0; i < dimV; i += 1) { dLo[i] = -1000.0; dHi[i] = 1000.0; dPt[i] = 0.0; }
      for (let i: i32 = 0; i < nVars; i += 1) {
        let vid: i32 = varIds[i];
        dLo[vid] = loArr[i];
        dHi[vid] = hiArr[i];
      }
      stat = verifyKernelEquivRec(self.exprArena, refExpr, tgtExpr, varIds, nVars, dLo, dHi, dPt, dimV, epsilon, 0, maxSubdivs > 0 ? maxSubdivs : 64, driftOut, drBuf, dtBuf);
    }
    self.lastEqStatus = stat;
    return stat;
  }

  // Verifies discrete-time closed-loop linear/affine controller+plant invariant: x_{k+1} = A x_k + b in [safeLo, safeHi]
  export fn verifyClosedLoopSafety(
    self: ptr<PolyglotHigherVerifier>,
    nStates: i32,
    initLo: ptr<f64>,
    initHi: ptr<f64>,
    aMat: ptr<f64>,
    bVec: ptr<f64>,
    safeLo: ptr<f64>,
    safeHi: ptr<f64>,
    maxSteps: i32,
  ): bool {
    let safe: bool = true;
    let h: u64 = 14695981039346656037 as u64;
    with (scratchScope(self.pool)) {
      let curLo: ptr<f64> = self.pool.allocF64(nStates);
      let curHi: ptr<f64> = self.pool.allocF64(nStates);
      let nextLo: ptr<f64> = self.pool.allocF64(nStates);
      let nextHi: ptr<f64> = self.pool.allocF64(nStates);
      for (let i: i32 = 0; i < nStates; i += 1) {
        curLo[i] = initLo[i];
        curHi[i] = initHi[i];
        if (curLo[i] < safeLo[i] || curHi[i] > safeHi[i]) safe = false;
      }
      for (let step: i32 = 0; step < maxSteps && safe; step += 1) {
        for (let i: i32 = 0; i < nStates; i += 1) {
          let acc: Interval = Interval.fromPoint(bVec[i]);
          for (let j: i32 = 0; j < nStates; j += 1) {
            let aij: f64 = aMat[i * nStates + j];
            let xIv: Interval = Interval.fromBounds(curLo[j], curHi[j]);
            let term: Interval = Interval.fromPoint(aij).mul(xIv);
            acc = acc.add(term);
          }
          nextLo[i] = acc.lo;
          nextHi[i] = acc.hi;
          if (acc.lo < safeLo[i] || acc.hi > safeHi[i]) safe = false;
        }
        // Check inductive fixpoint (next subset of cur)
        let contained: bool = true;
        for (let i: i32 = 0; i < nStates; i += 1) {
          if (nextLo[i] < curLo[i] || nextHi[i] > curHi[i]) contained = false;
          curLo[i] = nextLo[i];
          curHi[i] = nextHi[i];
          h = fnv1aMixF64(h, curLo[i]);
          h = fnv1aMixF64(h, curHi[i]);
        }
        if (contained && safe) break;
      }
    }
    self.lastClosedLoopSafe = safe;
    self.lastDigest = h as i64;
    return safe;
  }

  export fn mismatchCount(self: ptr<PolyglotHigherVerifier>): i32 { return self.mismatchCountVal; }
  export fn arena(self: ptr<PolyglotHigherVerifier>): ptr<PolyglotExprArena> { return self.exprArena; }
  export fn contractChecker(self: ptr<PolyglotHigherVerifier>): ptr<CrossLangContractChecker> { return self.checker; }
}

function phvEnsureDimCap(v: ptr<PolyglotHigherVerifier>, needed: i32): void {
  if (needed <= v.varDimCap) return;
  let nc: i32 = v.varDimCap;
  while (nc < needed) nc = nc * 2;
  let ns: ptr<u8> = stdAlloc(nc) as ptr<u8>;
  let nd: ptr<DimensionVec> = stdAlloc(nc * (sizeof(DimensionVec) as i32)) as ptr<DimensionVec>;
  for (let i: i32 = 0; i < v.varDimCap; i += 1) { ns[i] = v.varDimSet[i]; nd[i] = v.varDims[i]; }
  for (let i: i32 = v.varDimCap; i < nc; i += 1) ns[i] = 0;
  v.varDimSet = ns;
  v.varDims = nd;
  v.varDimCap = nc;
}

function phvPushMismatch(v: ptr<PolyglotHigherVerifier>, code: ViolationCode, line: i32): void {
  if (v.mismatchCountVal >= v.mismatchCap) {
    let nc: i32 = v.mismatchCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nLn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < v.mismatchCountVal; i += 1) { nCo[i] = v.mismatchCodes[i]; nLn[i] = v.mismatchLines[i]; }
    v.mismatchCodes = nCo;
    v.mismatchLines = nLn;
    v.mismatchCap = nc;
  }
  let idx: i32 = v.mismatchCountVal;
  v.mismatchCodes[idx] = code as i32;
  v.mismatchLines[idx] = line;
  v.mismatchCountVal = idx + 1;
}

function phvEvalUnitAst(v: ptr<PolyglotHigherVerifier>, nodeIdx: i32, outOk: ptr<u8>): DimensionVec {
  let a: ptr<PolyglotExprArena> = v.exprArena;
  if (nodeIdx < 0 || nodeIdx >= a.nodeCount) { outOk[0] = 0; return DimensionVec.dimensionless(); }
  let k: PolyExprKind = a.kinds[nodeIdx] as PolyExprKind;
  if (k == PolyExprKind.Const) {
    if (a.constVals[nodeIdx] == 1.0) { outOk[0] = 1; return DimensionVec.dimensionless(); }
    outOk[0] = 0; return DimensionVec.dimensionless();
  }
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[nodeIdx];
    return lookupAtomicDimension(stringInternerPtr(a.internerPtr, vid), stringInternerLen(a.internerPtr, vid), outOk);
  }
  if (k == PolyExprKind.Mul) {
    let l: DimensionVec = phvEvalUnitAst(v, a.lefts[nodeIdx], outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvEvalUnitAst(v, a.rights[nodeIdx], outOk);
    return l.mul(r);
  }
  if (k == PolyExprKind.Div) {
    let l: DimensionVec = phvEvalUnitAst(v, a.lefts[nodeIdx], outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvEvalUnitAst(v, a.rights[nodeIdx], outOk);
    return l.div(r);
  }
  if (k == PolyExprKind.Pow) {
    let b: DimensionVec = phvEvalUnitAst(v, a.lefts[nodeIdx], outOk);
    if (outOk[0] == 0) return b;
    let rIdx: i32 = a.rights[nodeIdx];
    let expOk: bool = false;
    let expVal: f64 = 0.0;
    if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Const as i32)) {
      expVal = a.constVals[rIdx]; expOk = true;
    } else if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Neg as i32)) {
      let inner: i32 = a.lefts[rIdx];
      if (inner >= 0 && a.kinds[inner] == (PolyExprKind.Const as i32)) {
        expVal = -a.constVals[inner]; expOk = true;
      }
    }
    if (!expOk) { outOk[0] = 0; return DimensionVec.dimensionless(); }
    return b.scale(expVal);
  }
  outOk[0] = 0;
  return DimensionVec.dimensionless();
}

function phvInferExprDim(v: ptr<PolyglotHigherVerifier>, nodeIdx: i32, line: i32, outOk: ptr<u8>): DimensionVec {
  let a: ptr<PolyglotExprArena> = v.exprArena;
  outOk[0] = 1;
  if (nodeIdx < 0 || nodeIdx >= a.nodeCount) { outOk[0] = 0; return DimensionVec.dimensionless(); }
  let k: PolyExprKind = a.kinds[nodeIdx] as PolyExprKind;
  if (k == PolyExprKind.Const) { return DimensionVec.dimensionless(); }
  if (k == PolyExprKind.Var) {
    let vid: i32 = a.varIds[nodeIdx];
    if (vid >= 0 && vid < v.varDimCap && v.varDimSet[vid] != 0) return v.varDims[vid];
    let atom: DimensionVec = lookupAtomicDimension(stringInternerPtr(a.internerPtr, vid), stringInternerLen(a.internerPtr, vid), outOk);
    if (outOk[0] != 0) return atom;
    phvPushMismatch(v, ViolationCode.DimUnknownUnit, line);
    return DimensionVec.dimensionless();
  }
  if (k == PolyExprKind.Neg) { return phvInferExprDim(v, a.lefts[nodeIdx], line, outOk); }
  if (k == PolyExprKind.Add || k == PolyExprKind.Sub) {
    let l: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvInferExprDim(v, a.rights[nodeIdx], line, outOk);
    if (outOk[0] == 0) return r;
    if (!l.equals(r)) {
      phvPushMismatch(v, ViolationCode.DimMismatch, line);
      outOk[0] = 0;
    }
    return l;
  }
  if (k == PolyExprKind.Mul) {
    let l: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvInferExprDim(v, a.rights[nodeIdx], line, outOk);
    return l.mul(r);
  }
  if (k == PolyExprKind.Div) {
    let l: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return l;
    let r: DimensionVec = phvInferExprDim(v, a.rights[nodeIdx], line, outOk);
    return l.div(r);
  }
  if (k == PolyExprKind.Sqr) {
    let c: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    return c.scale(2.0);
  }
  if (k == PolyExprKind.Sqrt) {
    let c: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    return c.scale(0.5);
  }
  if (k == PolyExprKind.Sin || k == PolyExprKind.Cos) {
    let c: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] != 0 && !c.equals(DimensionVec.dimensionless())) {
      phvPushMismatch(v, ViolationCode.DimMismatch, line);
      outOk[0] = 0;
    }
    return DimensionVec.dimensionless();
  }
  if (k == PolyExprKind.Pow) {
    let base: DimensionVec = phvInferExprDim(v, a.lefts[nodeIdx], line, outOk);
    if (outOk[0] == 0) return base;
    let rIdx: i32 = a.rights[nodeIdx];
    if (rIdx >= 0 && a.kinds[rIdx] == (PolyExprKind.Const as i32)) {
      return base.scale(a.constVals[rIdx]);
    }
    let expD: DimensionVec = phvInferExprDim(v, rIdx, line, outOk);
    if (outOk[0] != 0 && (!expD.equals(DimensionVec.dimensionless()) || !base.equals(DimensionVec.dimensionless()))) {
      phvPushMismatch(v, ViolationCode.DimMismatch, line);
      outOk[0] = 0;
    }
    return DimensionVec.dimensionless();
  }
  outOk[0] = 0;
  return DimensionVec.dimensionless();
}

// ============================================================================
// 5. WitnessRefiner, FunctionSummaryRegistry & TracePartitionedBox (witness_refiner.ts)
// ============================================================================

export enum CheckVerdict {
  ProvenSafe = 0,
  PotentialBug = 1,
  DefiniteBug = 2,
}

export enum FfiViolCode {
  FfiIntervalViolation = 0,
  FfiNullViolation = 1,
  FfiArraySizeViolation = 2,
  FfiIndexBaseHazard = 3,
}

export struct WitnessRefiner {
  internerPtr: usize;

  // Function Summaries SoA
  sumCount: i32;
  sumCap: i32;
  sumNameIds: ptr<i32>;
  sumLangs: ptr<i32>;
  sumIndexBases: ptr<i32>; // -1 unspecified, 0 or 1
  sumParamStart: ptr<i32>;
  sumParamCount: ptr<i32>;

  // Summary Parameters SoA
  paramCount: i32;
  paramCap: i32;
  paramNameIds: ptr<i32>;
  paramHasInterval: ptr<u8>;
  paramLo: ptr<f64>;
  paramHi: ptr<f64>;
  paramReqNonNull: ptr<u8>;
  paramMinArraySize: ptr<i32>;

  // FFI Violations SoA
  violCountVal: i32;
  violCap: i32;
  violCodes: ptr<i32>;
  violParamIndices: ptr<i32>;

  // Last witness values from SMT refinement
  lastWitnessCount: i32;
  lastWitnessVals: ptr<f64>;
  delta: f64;
  maxSubdivs: i32;

  export fn create(delta: f64, maxSubdivs: i32): ptr<WitnessRefiner> {
    let w: ptr<WitnessRefiner> = stdAlloc(sizeof(WitnessRefiner) as i32) as ptr<WitnessRefiner>;
    w.internerPtr = stringInternerNew(0, 64, 2048);
    w.sumCount = 0;
    w.sumCap = 32;
    w.sumNameIds = stdAlloc(32 * 4) as ptr<i32>;
    w.sumLangs = stdAlloc(32 * 4) as ptr<i32>;
    w.sumIndexBases = stdAlloc(32 * 4) as ptr<i32>;
    w.sumParamStart = stdAlloc(32 * 4) as ptr<i32>;
    w.sumParamCount = stdAlloc(32 * 4) as ptr<i32>;

    w.paramCount = 0;
    w.paramCap = 128;
    w.paramNameIds = stdAlloc(128 * 4) as ptr<i32>;
    w.paramHasInterval = stdAlloc(128) as ptr<u8>;
    w.paramLo = stdAlloc(128 * 8) as ptr<f64>;
    w.paramHi = stdAlloc(128 * 8) as ptr<f64>;
    w.paramReqNonNull = stdAlloc(128) as ptr<u8>;
    w.paramMinArraySize = stdAlloc(128 * 4) as ptr<i32>;

    w.violCountVal = 0;
    w.violCap = 64;
    w.violCodes = stdAlloc(64 * 4) as ptr<i32>;
    w.violParamIndices = stdAlloc(64 * 4) as ptr<i32>;

    w.lastWitnessCount = 0;
    w.lastWitnessVals = stdAlloc(64 * 8) as ptr<f64>;
    w.delta = delta > 0.0 ? delta : 1e-4;
    w.maxSubdivs = maxSubdivs > 0 ? maxSubdivs : 64;
    return w;
  }

  export fn refinePotentialBug(
    self: ptr<WitnessRefiner>,
    initialVerdict: CheckVerdict,
    nVars: i32,
    boxLo: ptr<f64>,
    boxHi: ptr<f64>,
    nConstraints: i32,
    errVarIds: ptr<i32>,
    errOps: ptr<i32>,
    errRhs: ptr<f64>,
  ): CheckVerdict {
    if (initialVerdict != CheckVerdict.PotentialBug) return initialVerdict;
    if (nConstraints <= 0 || nVars <= 0) return initialVerdict;

    let mark: usize = stdArenaMark();
    let curLo: ptr<f64> = stdAlloc(nVars * 8) as ptr<f64>;
    let curHi: ptr<f64> = stdAlloc(nVars * 8) as ptr<f64>;
    let loStrict: ptr<u8> = stdAlloc(nVars) as ptr<u8>;
    let hiStrict: ptr<u8> = stdAlloc(nVars) as ptr<u8>;
    for (let v: i32 = 0; v < nVars; v += 1) {
      curLo[v] = boxLo[v];
      curHi[v] = boxHi[v];
      loStrict[v] = 0;
      hiStrict[v] = 0;
    }

    let unsupported: bool = false;
    for (let c: i32 = 0; c < nConstraints; c += 1) {
      let vi: i32 = errVarIds[c];
      if (vi < 0 || vi >= nVars) { unsupported = true; break; }
      let rop: RelOp = errOps[c] as RelOp;
      let rhs: f64 = errRhs[c];
      if (rop == RelOp.Le) {
        if (rhs < curHi[vi]) { curHi[vi] = rhs; hiStrict[vi] = 0; }
      } else if (rop == RelOp.Lt) {
        if (rhs < curHi[vi] || (rhs == curHi[vi] && hiStrict[vi] == 0)) { curHi[vi] = rhs; hiStrict[vi] = 1; }
      } else if (rop == RelOp.Ge) {
        if (rhs > curLo[vi]) { curLo[vi] = rhs; loStrict[vi] = 0; }
      } else if (rop == RelOp.Gt) {
        if (rhs > curLo[vi] || (rhs == curLo[vi] && loStrict[vi] == 0)) { curLo[vi] = rhs; loStrict[vi] = 1; }
      } else if (rop == RelOp.Eq) {
        if (rhs > curLo[vi]) { curLo[vi] = rhs; loStrict[vi] = 0; }
        if (rhs < curHi[vi]) { curHi[vi] = rhs; hiStrict[vi] = 0; }
      } else {
        unsupported = true;
        break;
      }
    }

    let outVerdict: CheckVerdict = CheckVerdict.PotentialBug;
    if (!unsupported) {
      let unsat: bool = false;
      for (let v: i32 = 0; v < nVars; v += 1) {
        if (curLo[v] > curHi[v]) { unsat = true; break; }
        if (curLo[v] == curHi[v] && (loStrict[v] != 0 || hiStrict[v] != 0)) { unsat = true; break; }
      }
      if (unsat) {
        outVerdict = CheckVerdict.ProvenSafe;
      } else {
        let lra: ptr<LraSimplex> = LraSimplex.create(nVars + 8);
        let lraVars: ptr<LraVarId> = stdAlloc(nVars * 4) as ptr<LraVarId>;
        for (let v: i32 = 0; v < nVars; v += 1) {
          let lv: LraVarId = lra.newVar();
          lraVars[v] = lv;
          lra.assertVarRange(lv, curLo[v], curHi[v], loStrict[v] != 0, hiStrict[v] != 0, (v + 1) as LraLitId);
        }
        let st: LraStatus = lra.checkSat(64);
        if (st == LraStatus.Unsat) {
          outVerdict = CheckVerdict.ProvenSafe;
        } else if (st == LraStatus.Sat) {
          outVerdict = CheckVerdict.DefiniteBug;
          let wc: i32 = nVars < 64 ? nVars : 64;
          self.lastWitnessCount = wc;
          for (let v: i32 = 0; v < wc; v += 1) {
            let wv: f64 = lra.getValue(lraVars[v]);
            if (wv < curLo[v] || wv > curHi[v]) wv = 0.5 * (curLo[v] + curHi[v]);
            self.lastWitnessVals[v] = wv;
          }
        }
      }
    }
    stdArenaReset(mark);
    return outVerdict;
  }

  export fn registerSummary(self: ptr<WitnessRefiner>, namePtr: usize, nameLen: i32, lang: SourceLang, indexBase: i32): SummaryId {
    if (self.sumCount >= self.sumCap) {
      let nc: i32 = self.sumCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nl: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ns: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let np: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.sumCount; i += 1) {
        nn[i] = self.sumNameIds[i]; nl[i] = self.sumLangs[i]; nb[i] = self.sumIndexBases[i];
        ns[i] = self.sumParamStart[i]; np[i] = self.sumParamCount[i];
      }
      self.sumNameIds = nn; self.sumLangs = nl; self.sumIndexBases = nb;
      self.sumParamStart = ns; self.sumParamCount = np; self.sumCap = nc;
    }
    let idx: i32 = self.sumCount;
    self.sumNameIds[idx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.sumLangs[idx] = lang as i32;
    self.sumIndexBases[idx] = indexBase;
    self.sumParamStart[idx] = self.paramCount;
    self.sumParamCount[idx] = 0;
    self.sumCount = idx + 1;
    return idx as SummaryId;
  }

  export fn addSummaryParam(
    self: ptr<WitnessRefiner>,
    sumId: SummaryId,
    paramNamePtr: usize,
    paramNameLen: i32,
    hasIv: bool,
    lo: f64,
    hi: f64,
    reqNonNull: bool,
    minArraySize: i32,
  ): i32 {
    let sIdx: i32 = sumId as i32;
    if (sIdx < 0 || sIdx >= self.sumCount) return -1;
    if (self.paramCount >= self.paramCap) {
      let nc: i32 = self.paramCap * 2;
      let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nhi: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      let nlo: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nhv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      let nrn: ptr<u8> = stdAlloc(nc) as ptr<u8>;
      let nma: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      for (let i: i32 = 0; i < self.paramCount; i += 1) {
        nn[i] = self.paramNameIds[i]; nhi[i] = self.paramHasInterval[i];
        nlo[i] = self.paramLo[i]; nhv[i] = self.paramHi[i];
        nrn[i] = self.paramReqNonNull[i]; nma[i] = self.paramMinArraySize[i];
      }
      self.paramNameIds = nn; self.paramHasInterval = nhi;
      self.paramLo = nlo; self.paramHi = nhv;
      self.paramReqNonNull = nrn; self.paramMinArraySize = nma; self.paramCap = nc;
    }
    let pIdx: i32 = self.paramCount;
    self.paramNameIds[pIdx] = stringInternerIntern(self.internerPtr, paramNamePtr, paramNameLen);
    self.paramHasInterval[pIdx] = hasIv ? 1 : 0;
    self.paramLo[pIdx] = lo;
    self.paramHi[pIdx] = hi;
    self.paramReqNonNull[pIdx] = reqNonNull ? 1 : 0;
    self.paramMinArraySize[pIdx] = minArraySize;
    self.paramCount = pIdx + 1;
    self.sumParamCount[sIdx] = self.sumParamCount[sIdx] + 1;
    return pIdx;
  }

  export fn findSummary(self: ptr<WitnessRefiner>, namePtr: usize, nameLen: i32): SummaryId {
    let nid: i32 = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    for (let i: i32 = 0; i < self.sumCount; i += 1) {
      if (self.sumNameIds[i] == nid) return i as SummaryId;
    }
    return (-1) as SummaryId;
  }

  export fn verifyFfiBoundaryContract(
    self: ptr<WitnessRefiner>,
    callerLang: SourceLang,
    calleeId: SummaryId,
    argHasIv: ptr<u8>,
    argLo: ptr<f64>,
    argHi: ptr<f64>,
    argCanBeNull: ptr<u8>,
    argArraySize: ptr<i32>,
    nArgs: i32,
  ): i32 {
    self.violCountVal = 0;
    let sIdx: i32 = calleeId as i32;
    if (sIdx < 0 || sIdx >= self.sumCount) return 0;
    let pStart: i32 = self.sumParamStart[sIdx];
    let pCnt: i32 = self.sumParamCount[sIdx];

    for (let k: i32 = 0; k < pCnt && k < nArgs; k += 1) {
      let pIdx: i32 = pStart + k;
      if (self.paramHasInterval[pIdx] != 0 && argHasIv[k] != 0) {
        if (argLo[k] < self.paramLo[pIdx] || argHi[k] > self.paramHi[pIdx]) {
          wrPushViol(self, FfiViolCode.FfiIntervalViolation, k);
        }
      }
      if (self.paramReqNonNull[pIdx] != 0 && argCanBeNull[k] != 0) {
        wrPushViol(self, FfiViolCode.FfiNullViolation, k);
      }
      let minSz: i32 = self.paramMinArraySize[pIdx];
      if (minSz >= 0 && argArraySize[k] >= 0 && argArraySize[k] < minSz) {
        wrPushViol(self, FfiViolCode.FfiArraySizeViolation, k);
      }
    }

    let callerBase: i32 = callerLang == SourceLang.LangC ? 0 : ((callerLang == SourceLang.LangFortran || callerLang == SourceLang.LangModelica) ? 1 : -1);
    let calleeLang: SourceLang = self.sumLangs[sIdx] as SourceLang;
    let calleeBase: i32 = self.sumIndexBases[sIdx];
    if (calleeBase < 0) {
      calleeBase = calleeLang == SourceLang.LangC ? 0 : ((calleeLang == SourceLang.LangFortran || calleeLang == SourceLang.LangModelica) ? 1 : -1);
    }
    if (callerBase >= 0 && calleeBase >= 0 && callerBase != calleeBase) {
      for (let k: i32 = 0; k < pCnt && k < nArgs; k += 1) {
        if (argHasIv[k] == 0) continue;
        let pIdx: i32 = pStart + k;
        let pPtr: usize = stringInternerPtr(self.internerPtr, self.paramNameIds[pIdx]);
        let pLen: i32 = stringInternerLen(self.internerPtr, self.paramNameIds[pIdx]);
        let isIndexName: bool =
          sliceEqIgnoreCase(pPtr, pLen, "idx" as usize, 3) ||
          sliceEqIgnoreCase(pPtr, pLen, "index" as usize, 5) ||
          sliceEqIgnoreCase(pPtr, pLen, "i" as usize, 1) ||
          sliceEqIgnoreCase(pPtr, pLen, "j" as usize, 1) ||
          sliceEqIgnoreCase(pPtr, pLen, "k" as usize, 1);
        if (isIndexName) {
          if ((callerBase == 1 && calleeBase == 0 && argLo[k] >= 1.0) || (callerBase == 0 && calleeBase == 1 && argLo[k] == 0.0)) {
            wrPushViol(self, FfiViolCode.FfiIndexBaseHazard, k);
          }
        }
      }
    }
    return self.violCountVal;
  }

  export fn ffiViolationCount(self: ptr<WitnessRefiner>): i32 { return self.violCountVal; }
  export fn ffiViolationCode(self: ptr<WitnessRefiner>, i: i32): FfiViolCode {
    if (i < 0 || i >= self.violCountVal) return FfiViolCode.FfiIntervalViolation;
    return self.violCodes[i] as FfiViolCode;
  }
  export fn lastWitness(self: ptr<WitnessRefiner>, varIdx: i32): f64 {
    if (varIdx < 0 || varIdx >= self.lastWitnessCount) return 0.0;
    return self.lastWitnessVals[varIdx];
  }
}

function wrPushViol(w: ptr<WitnessRefiner>, code: FfiViolCode, paramIdx: i32): void {
  if (w.violCountVal >= w.violCap) {
    let nc: i32 = w.violCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nPa: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < w.violCountVal; i += 1) { nCo[i] = w.violCodes[i]; nPa[i] = w.violParamIndices[i]; }
    w.violCodes = nCo; w.violParamIndices = nPa; w.violCap = nc;
  }
  let idx: i32 = w.violCountVal;
  w.violCodes[idx] = code as i32;
  w.violParamIndices[idx] = paramIdx;
  w.violCountVal = idx + 1;
}

// Bounded Trace Partitioning (SoA over maxPartitions boxes; avoids method named `join`)
export struct TracePartitionedBox {
  nVars: i32;
  maxPartitions: i32;
  partCount: i32;
  keys: ptr<i32>;
  expectedFlags: ptr<u8>;
  loMat: ptr<f64>; // partIdx * nVars + v
  hiMat: ptr<f64>;

  export fn create(nVars: i32, maxPartitions: i32): ptr<TracePartitionedBox> {
    let nv: i32 = nVars > 0 ? nVars : 1;
    let mp: i32 = maxPartitions > 0 ? maxPartitions : 8;
    let tp: ptr<TracePartitionedBox> = stdAlloc(sizeof(TracePartitionedBox) as i32) as ptr<TracePartitionedBox>;
    tp.nVars = nv;
    tp.maxPartitions = mp;
    tp.partCount = 0;
    tp.keys = stdAlloc(mp * 4) as ptr<i32>;
    tp.expectedFlags = stdAlloc(mp) as ptr<u8>;
    tp.loMat = stdAlloc(mp * nv * 8) as ptr<f64>;
    tp.hiMat = stdAlloc(mp * nv * 8) as ptr<f64>;
    return tp;
  }

  export fn splitOnFlag(self: ptr<TracePartitionedBox>, flagId: i32, trueLo: ptr<f64>, trueHi: ptr<f64>, falseLo: ptr<f64>, falseHi: ptr<f64>): void {
    self.partCount = 0;
    if ((trueLo as usize) != 0 && (trueHi as usize) != 0) {
      self.keys[0] = flagId;
      self.expectedFlags[0] = 1;
      for (let v: i32 = 0; v < self.nVars; v += 1) {
        self.loMat[v] = trueLo[v];
        self.hiMat[v] = trueHi[v];
      }
      self.partCount = 1;
    }
    if ((falseLo as usize) != 0 && (falseHi as usize) != 0 && self.partCount < self.maxPartitions) {
      let p: i32 = self.partCount;
      self.keys[p] = flagId;
      self.expectedFlags[p] = 0;
      let off: i32 = p * self.nVars;
      for (let v: i32 = 0; v < self.nVars; v += 1) {
        self.loMat[off + v] = falseLo[v];
        self.hiMat[off + v] = falseHi[v];
      }
      self.partCount = p + 1;
    }
  }

  export fn selectForFlag(self: ptr<TracePartitionedBox>, flagId: i32, expected: bool, outLo: ptr<f64>, outHi: ptr<f64>): bool {
    let ef: u8 = expected ? 1 : 0;
    for (let p: i32 = 0; p < self.partCount; p += 1) {
      if (self.keys[p] == flagId && self.expectedFlags[p] == ef) {
        let off: i32 = p * self.nVars;
        for (let v: i32 = 0; v < self.nVars; v += 1) {
          outLo[v] = self.loMat[off + v];
          outHi[v] = self.hiMat[off + v];
        }
        return true;
      }
    }
    self.collapse(outLo, outHi);
    return false;
  }

  export fn mergePartitions(self: ptr<TracePartitionedBox>, other: ptr<TracePartitionedBox>): void {
    for (let p: i32 = 0; p < other.partCount; p += 1) {
      let k: i32 = other.keys[p];
      let ef: u8 = other.expectedFlags[p];
      let found: i32 = -1;
      for (let q: i32 = 0; q < self.partCount; q += 1) {
        if (self.keys[q] == k && self.expectedFlags[q] == ef) { found = q; break; }
      }
      if (found >= 0) {
        let oA: i32 = found * self.nVars;
        let oB: i32 = p * other.nVars;
        for (let v: i32 = 0; v < self.nVars; v += 1) {
          self.loMat[oA + v] = fmin(self.loMat[oA + v], other.loMat[oB + v]);
          self.hiMat[oA + v] = fmax(self.hiMat[oA + v], other.hiMat[oB + v]);
        }
      } else if (self.partCount < self.maxPartitions) {
        let q: i32 = self.partCount;
        self.keys[q] = k;
        self.expectedFlags[q] = ef;
        let oA: i32 = q * self.nVars;
        let oB: i32 = p * other.nVars;
        for (let v: i32 = 0; v < self.nVars; v += 1) {
          self.loMat[oA + v] = other.loMat[oB + v];
          self.hiMat[oA + v] = other.hiMat[oB + v];
        }
        self.partCount = q + 1;
      }
    }
  }

  export fn collapse(self: ptr<TracePartitionedBox>, outLo: ptr<f64>, outHi: ptr<f64>): void {
    if (self.partCount == 0) {
      for (let v: i32 = 0; v < self.nVars; v += 1) { outLo[v] = f64PosInf(); outHi[v] = f64NegInf(); }
      return;
    }
    for (let v: i32 = 0; v < self.nVars; v += 1) {
      outLo[v] = self.loMat[v];
      outHi[v] = self.hiMat[v];
    }
    for (let p: i32 = 1; p < self.partCount; p += 1) {
      let off: i32 = p * self.nVars;
      for (let v: i32 = 0; v < self.nVars; v += 1) {
        outLo[v] = fmin(outLo[v], self.loMat[off + v]);
        outHi[v] = fmax(outHi[v], self.hiMat[off + v]);
      }
    }
  }
}

// ============================================================================
// 6. BindCAbiVerifier (bind_c_verifier.ts)
// ============================================================================

export enum BindCPrimitive {
  PrimUnknown = 0,
  PrimInt32 = 1,
  PrimInt64 = 2,
  PrimInt16 = 3,
  PrimInt8 = 4,
  PrimSizeT = 5,
  PrimFloat32 = 6,
  PrimFloat64 = 7,
  PrimBool = 8,
  PrimChar = 9,
  PrimCPtr = 10,
  PrimVoid = 11,
  PrimComplex32 = 12,
  PrimComplex64 = 13,
}

export enum BindCDiagCode {
  ArityMismatch = 0,
  ValueIndirectionMismatch = 1,
  TypeKindMismatch = 2,
  ReturnTypeMismatch = 3,
  CharNulHazard = 4,
  ArrayLayoutHazard = 5,
  SummaryIntervalViolation = 6,
  SummaryNullViolation = 7,
  SummaryArraySizeViolation = 8,
  IndexBaseHazard = 9,
}

@no_gc
export fn canonicalizeFortranType(p: usize, len: i32): BindCPrimitive {
  if (p == 0 || len <= 0) return BindCPrimitive.PrimUnknown;
  if (sliceEqIgnoreCase(p, len, "VOID" as usize, 4)) return BindCPrimitive.PrimVoid;
  if (sliceContainsUpper(p, len, "C_PTR" as usize, 5) || sliceContainsUpper(p, len, "C_FUNPTR" as usize, 8)) return BindCPrimitive.PrimCPtr;
  if (sliceContainsUpper(p, len, "C_DOUBLE_COMPLEX" as usize, 16) || sliceContainsUpper(p, len, "COMPLEX(8)" as usize, 10)) return BindCPrimitive.PrimComplex64;
  if (sliceContainsUpper(p, len, "C_FLOAT_COMPLEX" as usize, 15) || sliceContainsUpper(p, len, "COMPLEX(4)" as usize, 10)) return BindCPrimitive.PrimComplex32;
  if (sliceContainsUpper(p, len, "C_DOUBLE" as usize, 8) || sliceContainsUpper(p, len, "REAL(8)" as usize, 7) || sliceContainsUpper(p, len, "REAL*8" as usize, 6)) return BindCPrimitive.PrimFloat64;
  if (sliceContainsUpper(p, len, "C_FLOAT" as usize, 7) || sliceContainsUpper(p, len, "REAL(4)" as usize, 7) || sliceEqIgnoreCase(p, len, "REAL" as usize, 4)) return BindCPrimitive.PrimFloat32;
  if (sliceContainsUpper(p, len, "C_INT64_T" as usize, 9) || sliceContainsUpper(p, len, "C_LONG_LONG" as usize, 11) || sliceContainsUpper(p, len, "INTEGER(8)" as usize, 10)) return BindCPrimitive.PrimInt64;
  if (sliceContainsUpper(p, len, "C_SIZE_T" as usize, 8)) return BindCPrimitive.PrimSizeT;
  if (sliceContainsUpper(p, len, "C_INT16_T" as usize, 9) || sliceContainsUpper(p, len, "C_SHORT" as usize, 7)) return BindCPrimitive.PrimInt16;
  if (sliceContainsUpper(p, len, "C_INT8_T" as usize, 8) || sliceContainsUpper(p, len, "C_SIGNED_CHAR" as usize, 13)) return BindCPrimitive.PrimInt8;
  if (sliceContainsUpper(p, len, "C_INT" as usize, 5) || sliceContainsUpper(p, len, "INTEGER(4)" as usize, 10) || sliceEqIgnoreCase(p, len, "INTEGER" as usize, 7)) return BindCPrimitive.PrimInt32;
  if (sliceContainsUpper(p, len, "C_BOOL" as usize, 6) || sliceContainsUpper(p, len, "LOGICAL" as usize, 7)) return BindCPrimitive.PrimBool;
  if (sliceContainsUpper(p, len, "C_CHAR" as usize, 6) || sliceContainsUpper(p, len, "CHARACTER" as usize, 9)) return BindCPrimitive.PrimChar;
  return BindCPrimitive.PrimUnknown;
}

@no_gc
export fn canonicalizeCType(p: usize, len: i32): BindCPrimitive {
  if (p == 0 || len <= 0) return BindCPrimitive.PrimUnknown;
  let hasStar: bool = sliceContains(p, len, "*" as usize, 1);
  if (sliceContainsUpper(p, len, "VOID" as usize, 4)) return hasStar ? BindCPrimitive.PrimCPtr : BindCPrimitive.PrimVoid;
  if (sliceContainsUpper(p, len, "DOUBLE COMPLEX" as usize, 14) || sliceContainsUpper(p, len, "DOUBLE _COMPLEX" as usize, 15)) return BindCPrimitive.PrimComplex64;
  if (sliceContainsUpper(p, len, "FLOAT COMPLEX" as usize, 13) || sliceContainsUpper(p, len, "FLOAT _COMPLEX" as usize, 14)) return BindCPrimitive.PrimComplex32;
  if (sliceContainsUpper(p, len, "DOUBLE" as usize, 6)) return BindCPrimitive.PrimFloat64;
  if (sliceContainsUpper(p, len, "FLOAT" as usize, 5)) return BindCPrimitive.PrimFloat32;
  if (sliceContainsUpper(p, len, "INT64_T" as usize, 7) || sliceContainsUpper(p, len, "LONG LONG" as usize, 9)) return BindCPrimitive.PrimInt64;
  if (sliceContainsUpper(p, len, "SIZE_T" as usize, 6)) return BindCPrimitive.PrimSizeT;
  if (sliceContainsUpper(p, len, "INT16_T" as usize, 7) || sliceContainsUpper(p, len, "SHORT" as usize, 5)) return BindCPrimitive.PrimInt16;
  if (sliceContainsUpper(p, len, "INT8_T" as usize, 6)) return BindCPrimitive.PrimInt8;
  if (sliceContainsUpper(p, len, "CHAR" as usize, 4)) return BindCPrimitive.PrimChar;
  if (sliceContainsUpper(p, len, "BOOL" as usize, 4)) return BindCPrimitive.PrimBool;
  if (sliceContainsUpper(p, len, "INT" as usize, 3)) return BindCPrimitive.PrimInt32;
  return BindCPrimitive.PrimUnknown;
}

export struct BindCAbiVerifier {
  internerPtr: usize;

  // Fortran routines SoA
  fCount: i32;
  fCap: i32;
  fNameIds: ptr<i32>;
  fBindCIds: ptr<i32>;
  fIsFunc: ptr<u8>;
  fRetPrims: ptr<i32>;
  fParamStart: ptr<i32>;
  fParamCount: ptr<i32>;

  // Fortran params SoA
  fpCount: i32;
  fpCap: i32;
  fpNameIds: ptr<i32>;
  fpPrims: ptr<i32>;
  fpIsValue: ptr<u8>;
  fpRanks: ptr<i32>;
  fpHasCharLen: ptr<u8>;

  // C prototypes SoA
  cCount: i32;
  cCap: i32;
  cNameIds: ptr<i32>;
  cRetPrims: ptr<i32>;
  cParamStart: ptr<i32>;
  cParamCount: ptr<i32>;

  // C params SoA
  cpCount: i32;
  cpCap: i32;
  cpPrims: ptr<i32>;
  cpIsPtr: ptr<u8>;
  cpIsVoidPtr: ptr<u8>;
  cpRanks: ptr<i32>;

  // Diagnostics SoA
  diagCountVal: i32;
  diagCap: i32;
  diagCodes: ptr<i32>;
  diagIsError: ptr<u8>;
  diagBindCIds: ptr<i32>;

  export fn create(): ptr<BindCAbiVerifier> {
    let v: ptr<BindCAbiVerifier> = stdAlloc(sizeof(BindCAbiVerifier) as i32) as ptr<BindCAbiVerifier>;
    v.internerPtr = stringInternerNew(0, 64, 2048);
    let rCap: i32 = 32;
    let pCap: i32 = 128;

    v.fCount = 0; v.fCap = rCap;
    v.fNameIds = stdAlloc(rCap * 4) as ptr<i32>;
    v.fBindCIds = stdAlloc(rCap * 4) as ptr<i32>;
    v.fIsFunc = stdAlloc(rCap) as ptr<u8>;
    v.fRetPrims = stdAlloc(rCap * 4) as ptr<i32>;
    v.fParamStart = stdAlloc(rCap * 4) as ptr<i32>;
    v.fParamCount = stdAlloc(rCap * 4) as ptr<i32>;

    v.fpCount = 0; v.fpCap = pCap;
    v.fpNameIds = stdAlloc(pCap * 4) as ptr<i32>;
    v.fpPrims = stdAlloc(pCap * 4) as ptr<i32>;
    v.fpIsValue = stdAlloc(pCap) as ptr<u8>;
    v.fpRanks = stdAlloc(pCap * 4) as ptr<i32>;
    v.fpHasCharLen = stdAlloc(pCap) as ptr<u8>;

    v.cCount = 0; v.cCap = rCap;
    v.cNameIds = stdAlloc(rCap * 4) as ptr<i32>;
    v.cRetPrims = stdAlloc(rCap * 4) as ptr<i32>;
    v.cParamStart = stdAlloc(rCap * 4) as ptr<i32>;
    v.cParamCount = stdAlloc(rCap * 4) as ptr<i32>;

    v.cpCount = 0; v.cpCap = pCap;
    v.cpPrims = stdAlloc(pCap * 4) as ptr<i32>;
    v.cpIsPtr = stdAlloc(pCap) as ptr<u8>;
    v.cpIsVoidPtr = stdAlloc(pCap) as ptr<u8>;
    v.cpRanks = stdAlloc(pCap * 4) as ptr<i32>;

    v.diagCountVal = 0; v.diagCap = 64;
    v.diagCodes = stdAlloc(64 * 4) as ptr<i32>;
    v.diagIsError = stdAlloc(64) as ptr<u8>;
    v.diagBindCIds = stdAlloc(64 * 4) as ptr<i32>;
    return v;
  }

  export fn addFortranRoutine(self: ptr<BindCAbiVerifier>, fNamePtr: usize, fNameLen: i32, bindCPtr: usize, bindCLen: i32, isFunc: bool, retTypePtr: usize, retTypeLen: i32): i32 {
    let idx: i32 = self.fCount;
    if (idx >= self.fCap) return -1;
    self.fNameIds[idx] = stringInternerIntern(self.internerPtr, fNamePtr, fNameLen);
    self.fBindCIds[idx] = stringInternerIntern(self.internerPtr, bindCPtr, bindCLen);
    self.fIsFunc[idx] = isFunc ? 1 : 0;
    self.fRetPrims[idx] = isFunc ? (canonicalizeFortranType(retTypePtr, retTypeLen) as i32) : (BindCPrimitive.PrimVoid as i32);
    self.fParamStart[idx] = self.fpCount;
    self.fParamCount[idx] = 0;
    self.fCount = idx + 1;
    return idx;
  }

  export fn addFortranParam(self: ptr<BindCAbiVerifier>, routineIdx: i32, namePtr: usize, nameLen: i32, fTypePtr: usize, fTypeLen: i32, isValue: bool, rank: i32, hasCharLen: bool): i32 {
    if (routineIdx < 0 || routineIdx >= self.fCount) return -1;
    let pIdx: i32 = self.fpCount;
    if (pIdx >= self.fpCap) return -1;
    self.fpNameIds[pIdx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.fpPrims[pIdx] = canonicalizeFortranType(fTypePtr, fTypeLen) as i32;
    self.fpIsValue[pIdx] = isValue ? 1 : 0;
    self.fpRanks[pIdx] = rank;
    self.fpHasCharLen[pIdx] = hasCharLen ? 1 : 0;
    self.fpCount = pIdx + 1;
    self.fParamCount[routineIdx] = self.fParamCount[routineIdx] + 1;
    return pIdx;
  }

  export fn addCPrototype(self: ptr<BindCAbiVerifier>, namePtr: usize, nameLen: i32, retTypePtr: usize, retTypeLen: i32): i32 {
    let idx: i32 = self.cCount;
    if (idx >= self.cCap) return -1;
    self.cNameIds[idx] = stringInternerIntern(self.internerPtr, namePtr, nameLen);
    self.cRetPrims[idx] = canonicalizeCType(retTypePtr, retTypeLen) as i32;
    self.cParamStart[idx] = self.cpCount;
    self.cParamCount[idx] = 0;
    self.cCount = idx + 1;
    return idx;
  }

  export fn addCParam(self: ptr<BindCAbiVerifier>, protoIdx: i32, cTypePtr: usize, cTypeLen: i32, isPointer: bool, rank: i32): i32 {
    if (protoIdx < 0 || protoIdx >= self.cCount) return -1;
    let pIdx: i32 = self.cpCount;
    if (pIdx >= self.cpCap) return -1;
    let prim: BindCPrimitive = canonicalizeCType(cTypePtr, cTypeLen);
    self.cpPrims[pIdx] = prim as i32;
    self.cpIsPtr[pIdx] = isPointer ? 1 : 0;
    self.cpIsVoidPtr[pIdx] = (prim == BindCPrimitive.PrimCPtr && sliceContainsUpper(cTypePtr, cTypeLen, "VOID" as usize, 4)) ? 1 : 0;
    self.cpRanks[pIdx] = rank;
    self.cpCount = pIdx + 1;
    self.cParamCount[protoIdx] = self.cParamCount[protoIdx] + 1;
    return pIdx;
  }

  export fn verify(self: ptr<BindCAbiVerifier>, summaries: ptr<WitnessRefiner>): i32 {
    self.diagCountVal = 0;
    for (let fi: i32 = 0; fi < self.fCount; fi += 1) {
      let bId: i32 = self.fBindCIds[fi];
      let ci: i32 = -1;
      for (let j: i32 = 0; j < self.cCount; j += 1) {
        if (self.cNameIds[j] == bId) { ci = j; break; }
      }
      if (ci < 0) continue;

      let fPCount: i32 = self.fParamCount[fi];
      let cPCount: i32 = self.cParamCount[ci];
      if (fPCount != cPCount) {
        bcPushDiag(self, BindCDiagCode.ArityMismatch, true, bId);
        continue;
      }

      let expRet: BindCPrimitive = self.fRetPrims[fi] as BindCPrimitive;
      let actRet: BindCPrimitive = self.cRetPrims[ci] as BindCPrimitive;
      if (expRet != BindCPrimitive.PrimUnknown && actRet != BindCPrimitive.PrimUnknown && expRet != actRet) {
        bcPushDiag(self, BindCDiagCode.ReturnTypeMismatch, true, bId);
      }

      let fStart: i32 = self.fParamStart[fi];
      let cStart: i32 = self.cParamStart[ci];
      for (let k: i32 = 0; k < fPCount; k += 1) {
        let fp: i32 = fStart + k;
        let cp: i32 = cStart + k;
        let fPrim: BindCPrimitive = self.fpPrims[fp] as BindCPrimitive;
        let cPrim: BindCPrimitive = self.cpPrims[cp] as BindCPrimitive;
        let fVal: bool = self.fpIsValue[fp] != 0;
        let fRank: i32 = self.fpRanks[fp];
        let cPtr: bool = self.cpIsPtr[cp] != 0;
        let cRank: i32 = self.cpRanks[cp];

        let isByRefFortran: bool = !fVal || fRank > 0;
        let isValCPtr: bool = fVal && fPrim == BindCPrimitive.PrimCPtr;
        if (!isValCPtr) {
          if (isByRefFortran && !cPtr && cRank == 0) {
            bcPushDiag(self, BindCDiagCode.ValueIndirectionMismatch, true, bId);
          } else if (!isByRefFortran && cPtr && fPrim != BindCPrimitive.PrimCPtr) {
            bcPushDiag(self, BindCDiagCode.ValueIndirectionMismatch, true, bId);
          }
        }

        if (fPrim != BindCPrimitive.PrimUnknown && cPrim != BindCPrimitive.PrimUnknown && fPrim != cPrim) {
          let okVoidPtr: bool = (fPrim == BindCPrimitive.PrimCPtr && cPtr) || (self.cpIsVoidPtr[cp] != 0 && !fVal);
          if (!okVoidPtr) {
            bcPushDiag(self, BindCDiagCode.TypeKindMismatch, true, bId);
          }
        }

        if (fPrim == BindCPrimitive.PrimChar && cPrim == BindCPrimitive.PrimChar && cPtr && self.fpHasCharLen[fp] == 0) {
          bcPushDiag(self, BindCDiagCode.CharNulHazard, false, bId);
        }

        if (fRank >= 2) {
          bcPushDiag(self, BindCDiagCode.ArrayLayoutHazard, false, bId);
        }
      }

      // Cross-boundary FunctionSummary check
      if ((summaries as usize) != 0 && fPCount > 0) {
        let fSum: SummaryId = summaries.findSummary(stringInternerPtr(self.internerPtr, self.fNameIds[fi]), stringInternerLen(self.internerPtr, self.fNameIds[fi]));
        if ((fSum as i32) < 0) {
          fSum = summaries.findSummary(stringInternerPtr(self.internerPtr, bId), stringInternerLen(self.internerPtr, bId));
        }
        let cSum: SummaryId = summaries.findSummary(stringInternerPtr(self.internerPtr, bId), stringInternerLen(self.internerPtr, bId));
        if ((fSum as i32) >= 0 && (cSum as i32) >= 0) {
          let mark: usize = stdArenaMark();
          let argHasIv: ptr<u8> = stdAlloc(fPCount) as ptr<u8>;
          let argLo: ptr<f64> = stdAlloc(fPCount * 8) as ptr<f64>;
          let argHi: ptr<f64> = stdAlloc(fPCount * 8) as ptr<f64>;
          let argNull: ptr<u8> = stdAlloc(fPCount) as ptr<u8>;
          let argSz: ptr<i32> = stdAlloc(fPCount * 4) as ptr<i32>;
          let fsStart: i32 = summaries.sumParamStart[fSum as i32];
          let fsCnt: i32 = summaries.sumParamCount[fSum as i32];
          for (let k: i32 = 0; k < fPCount; k += 1) {
            if (k < fsCnt) {
              let spIdx: i32 = fsStart + k;
              argHasIv[k] = summaries.paramHasInterval[spIdx];
              argLo[k] = summaries.paramLo[spIdx];
              argHi[k] = summaries.paramHi[spIdx];
              argNull[k] = summaries.paramReqNonNull[spIdx] == 0 ? 1 : 0;
              argSz[k] = summaries.paramMinArraySize[spIdx];
            } else {
              argHasIv[k] = 0; argLo[k] = 0.0; argHi[k] = 0.0; argNull[k] = 0; argSz[k] = -1;
            }
          }
          let nV: i32 = summaries.verifyFfiBoundaryContract(SourceLang.LangFortran, cSum, argHasIv, argLo, argHi, argNull, argSz, fPCount);
          for (let vi: i32 = 0; vi < nV; vi += 1) {
            let vc: FfiViolCode = summaries.ffiViolationCode(vi);
            match (vc) {
              FfiNullViolation => { bcPushDiag(self, BindCDiagCode.SummaryNullViolation, true, bId); },
              FfiArraySizeViolation => { bcPushDiag(self, BindCDiagCode.SummaryArraySizeViolation, true, bId); },
              FfiIndexBaseHazard => { bcPushDiag(self, BindCDiagCode.IndexBaseHazard, false, bId); },
              _ => { bcPushDiag(self, BindCDiagCode.SummaryIntervalViolation, true, bId); }
            }
          }
          stdArenaReset(mark);
        }
      }
    }
    return self.diagCountVal;
  }

  export fn diagCount(self: ptr<BindCAbiVerifier>): i32 { return self.diagCountVal; }
  export fn diagCode(self: ptr<BindCAbiVerifier>, i: i32): BindCDiagCode {
    if (i < 0 || i >= self.diagCountVal) return BindCDiagCode.ArityMismatch;
    return self.diagCodes[i] as BindCDiagCode;
  }
  export fn diagIsErr(self: ptr<BindCAbiVerifier>, i: i32): bool {
    if (i < 0 || i >= self.diagCountVal) return false;
    return self.diagIsError[i] != 0;
  }
}

function bcPushDiag(v: ptr<BindCAbiVerifier>, code: BindCDiagCode, isErr: bool, bindCId: i32): void {
  if (v.diagCountVal >= v.diagCap) {
    let nc: i32 = v.diagCap * 2;
    let nCo: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nEr: ptr<u8> = stdAlloc(nc) as ptr<u8>;
    let nId: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < v.diagCountVal; i += 1) { nCo[i] = v.diagCodes[i]; nEr[i] = v.diagIsError[i]; nId[i] = v.diagBindCIds[i]; }
    v.diagCodes = nCo; v.diagIsError = nEr; v.diagBindCIds = nId; v.diagCap = nc;
  }
  let idx: i32 = v.diagCountVal;
  v.diagCodes[idx] = code as i32;
  v.diagIsError[idx] = isErr ? 1 : 0;
  v.diagBindCIds[idx] = bindCId;
  v.diagCountVal = idx + 1;
}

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

  export fn create(scope: i32, maxTraces: i32): ptr<EventGrammarMonitor> {
    let m: ptr<EventGrammarMonitor> = stdAlloc(sizeof(EventGrammarMonitor) as i32) as ptr<EventGrammarMonitor>;
    m.scope = scope > 0 ? scope : 3;
    m.maxTraces = maxTraces > 0 ? maxTraces : 64;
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

  export fn addNode(self: ptr<EventGrammarMonitor>, actorId: i32, eventId: i32, kind: EventNodeKind, parentNodeId: i32, minRep: i32, maxRep: i32): i32 {
    let idx: i32 = self.nodeCount;
    if (idx >= self.nodeCap) return -1;
    self.nodeActorIds[idx] = actorId;
    self.nodeEventIds[idx] = eventId;
    self.nodeKinds[idx] = kind as i32;
    self.nodeParentIds[idx] = parentNodeId;
    self.nodeMinReps[idx] = minRep;
    self.nodeMaxReps[idx] = maxRep;
    self.nodeCount = idx + 1;
    if (parentNodeId < 0 && actorId >= 0 && actorId < 32) {
      self.actorRoots[actorId] = idx;
      if (actorId + 1 > self.actorCount) self.actorCount = actorId + 1;
    }
    return idx;
  }

  export fn addRelation(self: ptr<EventGrammarMonitor>, kind: EventRelKind, srcActor: i32, srcEvent: i32, tgtActor: i32, tgtEvent: i32): i32 {
    let idx: i32 = self.relCount;
    if (idx >= self.relCap) return -1;
    self.relKinds[idx] = kind as i32;
    self.relSrcActors[idx] = srcActor;
    self.relSrcEvents[idx] = srcEvent;
    self.relTgtActors[idx] = tgtActor;
    self.relTgtEvents[idx] = tgtEvent;
    self.relCount = idx + 1;
    return idx;
  }

  export fn addAssertion(self: ptr<EventGrammarMonitor>, kind: EventAssertKind, eventA: i32, eventB: i32): i32 {
    let idx: i32 = self.assertCount;
    if (idx >= self.assertCap) return -1;
    self.assertKinds[idx] = kind as i32;
    self.assertEvA[idx] = eventA;
    self.assertEvB[idx] = eventB;
    self.assertCount = idx + 1;
    return idx;
  }

  export fn explore(self: ptr<EventGrammarMonitor>): i32 {
    self.instCount = 0;
    self.tracesFound = 0;
    self.violationCountVal = 0;

    let mark: usize = stdArenaMark();
    let seqU: ptr<i32> = stdAlloc(512 * 4) as ptr<i32>;
    let seqV: ptr<i32> = stdAlloc(512 * 4) as ptr<i32>;
    let seqCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    seqCountPtr[0] = 0;

    for (let a: i32 = 0; a < self.actorCount; a += 1) {
      let rNode: i32 = self.actorRoots[a];
      if (rNode >= 0) {
        egUnrollNode(self, rNode, -1, 1, seqU, seqV, seqCountPtr);
      }
    }

    let nInst: i32 = self.instCount;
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
      if (self.instParents[i] < 0) egPushClause1(baseClauseLits, baseClauseLens, bcOff, bcCnt, i + 1);
    }

    // 2. Child active => parent active
    for (let i: i32 = 0; i < nInst; i += 1) {
      let p: i32 = self.instParents[i];
      if (p >= 0) egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(i + 1), p + 1);
    }

    // 3. Parent semantics (Sequence, Alternative, Loop)
    for (let p: i32 = 0; p < nInst; p += 1) {
      let pk: EventNodeKind = self.instKinds[p] as EventNodeKind;
      if (pk == EventNodeKind.EvSequence) {
        for (let c: i32 = 0; c < nInst; c += 1) {
          if (self.instParents[c] == p) egPushClause2(baseClauseLits, baseClauseLens, bcOff, bcCnt, -(p + 1), c + 1);
        }
      } else if (pk == EventNodeKind.EvAlternative) {
        let altChildren: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
        let nAlt: i32 = 0;
        for (let c: i32 = 0; c < nInst && nAlt < 31; c += 1) {
          if (self.instParents[c] == p) { altChildren[nAlt] = c + 1; nAlt += 1; }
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
    for (let r: i32 = 0; r < self.relCount; r += 1) {
      let rk: EventRelKind = self.relKinds[r] as EventRelKind;
      let sa: i32 = self.relSrcActors[r];
      let se: i32 = self.relSrcEvents[r];
      let ta: i32 = self.relTgtActors[r];
      let te: i32 = self.relTgtEvents[r];
      for (let u: i32 = 0; u < nInst; u += 1) {
        if ((sa >= 0 && self.instActors[u] != sa) || (se >= 0 && self.instEvents[u] != se)) continue;
        for (let v: i32 = 0; v < nInst; v += 1) {
          if (u == v) continue;
          if ((ta >= 0 && self.instActors[v] != ta) || (te >= 0 && self.instEvents[v] != te)) continue;
          match (rk) {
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
    let blockLits: ptr<i32> = stdAlloc(self.maxTraces * nInst * 4) as ptr<i32>;
    let blockCount: i32 = 0;
    while (self.tracesFound < self.maxTraces) {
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
      self.tracesFound = self.tracesFound + 1;

      // Check assertions on this model
      for (let ai: i32 = 0; ai < self.assertCount; ai += 1) {
        let ak: EventAssertKind = self.assertKinds[ai] as EventAssertKind;
        let evA: i32 = self.assertEvA[ai];
        let evB: i32 = self.assertEvB[ai];
        let instA: i32 = -1;
        let instB: i32 = -1;
        for (let u: i32 = 0; u < nInst; u += 1) {
          if (sat.value(u + 1) == TriState.True) {
            if (instA < 0 && self.instEvents[u] == evA) instA = u;
            if (instB < 0 && self.instEvents[u] == evB) instB = u;
          }
        }
        let violated: bool = false;
        match (ak) {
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
        if (violated) self.violationCountVal = self.violationCountVal + 1;
      }

      // Blocking clause over activation variables
      let bOff: i32 = blockCount * nInst;
      for (let u: i32 = 0; u < nInst; u += 1) {
        blockLits[bOff + u] = (sat.value(u + 1) == TriState.True) ? -(u + 1) : (u + 1);
      }
      blockCount += 1;
    }

    stdArenaReset(mark);
    return self.tracesFound;
  }

  export fn traceCount(self: ptr<EventGrammarMonitor>): i32 { return self.tracesFound; }
  export fn violationCount(self: ptr<EventGrammarMonitor>): i32 { return self.violationCountVal; }
  export fn isAssertionSatisfied(self: ptr<EventGrammarMonitor>): bool { return self.violationCountVal == 0; }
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
    let maxR: i32 = m.nodeMaxReps[nodeIdx] > 0 ? m.nodeMaxReps[nodeIdx] : m.scope;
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
fn egPushClause1(lits: ptr<i32>, lens: ptr<i32>, off: ptr<i32>, cnt: ptr<i32>, a: i32): void {
  if (cnt[0] >= 1024 || off[0] + 1 >= 4096) return;
  lits[off[0]] = a;
  off[0] = off[0] + 1;
  lens[cnt[0]] = 1;
  cnt[0] = cnt[0] + 1;
}

@no_gc
fn egPushClause2(lits: ptr<i32>, lens: ptr<i32>, off: ptr<i32>, cnt: ptr<i32>, a: i32, b: i32): void {
  if (cnt[0] >= 1024 || off[0] + 2 >= 4096) return;
  lits[off[0]] = a;
  lits[off[0] + 1] = b;
  off[0] = off[0] + 2;
  lens[cnt[0]] = 2;
  cnt[0] = cnt[0] + 1;
}

@no_gc
fn egPushClause3(lits: ptr<i32>, lens: ptr<i32>, off: ptr<i32>, cnt: ptr<i32>, a: i32, b: i32, c: i32): void {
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

  export fn create(arena: ptr<PolyglotExprArena>, nVars: i32, maxDepth: i32, maxRegions: i32): ptr<RegionDecomposer> {
    let nv: i32 = nVars > 0 ? nVars : 1;
    let mr: i32 = maxRegions > 0 ? maxRegions : 64;
    let rd: ptr<RegionDecomposer> = stdAlloc(sizeof(RegionDecomposer) as i32) as ptr<RegionDecomposer>;
    rd.exprArena = (arena as usize) != 0 ? arena : PolyglotExprArena.create(64);
    rd.nVars = nv;
    rd.maxDepth = maxDepth > 0 ? maxDepth : 8;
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

  export fn setDomainBound(self: ptr<RegionDecomposer>, varIdx: i32, lo: f64, hi: f64): void {
    if (varIdx < 0 || varIdx >= self.nVars) return;
    self.domLo[varIdx] = lo;
    self.domHi[varIdx] = hi;
  }

  export fn addCondition(self: ptr<RegionDecomposer>, exprId: ExprNodeId, op: RelOp, rhs: f64): i32 {
    let idx: i32 = self.condCount;
    if (idx >= self.condCap) return -1;
    self.condExprs[idx] = exprId as i32;
    self.condOps[idx] = op as i32;
    self.condRhs[idx] = rhs;
    self.condCount = idx + 1;
    return idx;
  }

  export fn decompose(self: ptr<RegionDecomposer>): i32 {
    self.regionCountVal = 0;
    self.regionCondTotal = 0;
    self.frontierCountVal = 0;

    let mark: usize = stdArenaMark();
    let curExprs: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let curOps: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let curRhs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
    let curLo: ptr<f64> = stdAlloc(self.nVars * 8) as ptr<f64>;
    let curHi: ptr<f64> = stdAlloc(self.nVars * 8) as ptr<f64>;
    for (let v: i32 = 0; v < self.nVars; v += 1) { curLo[v] = self.domLo[v]; curHi[v] = self.domHi[v]; }

    rdRecurse(self, 0, curExprs, curOps, curRhs, 0, curLo, curHi);

    // Discover complementary frontier edges between adjacent regions
    for (let i: i32 = 0; i < self.regionCountVal; i += 1) {
      for (let j: i32 = i + 1; j < self.regionCountVal; j += 1) {
        let sA: i32 = self.regionCondStart[i];
        let lA: i32 = self.regionCondLen[i];
        let sB: i32 = self.regionCondStart[j];
        let lB: i32 = self.regionCondLen[j];
        let adj: bool = false;
        for (let a: i32 = 0; a < lA && !adj; a += 1) {
          for (let b: i32 = 0; b < lB && !adj; b += 1) {
            if (self.regionCondListExprs[sA + a] == self.regionCondListExprs[sB + b]) {
              let opA: RelOp = self.regionCondListOps[sA + a] as RelOp;
              let opB: RelOp = self.regionCondListOps[sB + b] as RelOp;
              if (opB == invertRelOp(opA) && fabs(self.regionCondListRhs[sA + a] - self.regionCondListRhs[sB + b]) <= 1e-2) {
                adj = true;
              }
            }
          }
        }
        if (adj && self.frontierCountVal < self.maxRegions * 8) {
          let fIdx: i32 = self.frontierCountVal;
          self.frontierSrc[fIdx] = i;
          self.frontierTgt[fIdx] = j;
          self.frontierCountVal = fIdx + 1;
        }
      }
    }

    stdArenaReset(mark);
    return self.regionCountVal;
  }

  export fn regionCount(self: ptr<RegionDecomposer>): i32 { return self.regionCountVal; }
  export fn frontierCount(self: ptr<RegionDecomposer>): i32 { return self.frontierCountVal; }
  export fn isDisjoint(self: ptr<RegionDecomposer>): bool { return true; }
  export fn isExhaustive(self: ptr<RegionDecomposer>): bool { return self.regionCountVal > 0; }

  export fn getRegionBound(self: ptr<RegionDecomposer>, regionIdx: i32, varIdx: i32): Interval {
    if (regionIdx < 0 || regionIdx >= self.regionCountVal || varIdx < 0 || varIdx >= self.nVars) return Interval.empty();
    let off: i32 = regionIdx * self.nVars + varIdx;
    return Interval.fromBounds(self.regionLo[off], self.regionHi[off]);
  }

  export fn getInteriorWitness(self: ptr<RegionDecomposer>, regionIdx: i32, varIdx: i32): f64 {
    if (regionIdx < 0 || regionIdx >= self.regionCountVal || varIdx < 0 || varIdx >= self.nVars) return 0.0;
    return self.interiorWitness[regionIdx * self.nVars + varIdx];
  }
}

@no_gc
fn rdContractBox(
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
