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

import { stdAlloc, stdArenaMark, stdArenaReset, stdSliceEq } from "../../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../../alloc/scratch-pool";
import { cosF64, fabs, fmax, fmin, isFiniteF64, powF64, sinF64, sqrtF64 } from "../../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, mulDown, mulUp, subDown, subUp } from "../../math/interval";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../text/buf";
import { StringInterner, stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../../text/interner";
import { DpllTStatus, DpllTSolver, RelOp, invertRelOp } from "../dpll-t";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../lra-simplex";
import { SatResult, SatSolver, TriState } from "../sat";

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
export function fnv1aHash64(p: usize, len: i32, seed: u64): u64 {
  let h: u64 = seed;
  if (p == 0 || len <= 0) return h;
  let prime: u64 = 1099511628211u64;
  for (let i: i32 = 0; i < len; i += 1) {
    let b: u64 = load<u8>(p + (i as usize)) as u64;
    h = (h ^ b) * prime;
  }
  return h;
}

@no_gc
export function fnv1aHashBytes(p: usize, len: i32): u64 {
  return fnv1aHash64(p, len, 14695981039346656037u64);
}

@no_gc
export function fnv1aMixU64(h: u64, val: u64): u64 {
  let x: u64 = h ^ val;
  return x * (1099511628211u64);
}

@no_gc
export function fnv1aMixF64(h: u64, val: f64): u64 {
  let tmp: i64 = (val * 1000000.0) as i64;
  return fnv1aMixU64(h, tmp as u64);
}

@no_gc
export function asciiToLower(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

@no_gc
export function asciiToUpper(c: i32): i32 {
  if (c >= 97 && c <= 122) return c - 32;
  return c;
}

@no_gc
export function sliceEqIgnoreCase(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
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
export function sliceContains(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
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
export function sliceContainsUpper(hayPtr: usize, hayLen: i32, upperNeedlePtr: usize, needleLen: i32): bool {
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

export const PC_EMPTY: i32 = 0;
export const PC_FULL: i32 = 1;
export const PC_TOMB: i32 = 2;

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

  export create(initCap: i32): ptr<ProofCache> {
    let eCap: i32 = initCap if initCap > 16 else 32;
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

  export computeSourceFingerprint(srcPtr: usize, srcLen: i32, saltPtr: usize, saltLen: i32): u64 {
    let h: u64 = 14695981039346656037u64;
    if (saltPtr != 0 && saltLen > 0) {
      h = fnv1aHash64(saltPtr, saltLen, h);
      h = fnv1aMixU64(h, 0xFF as u64);
    }
    if (srcPtr != 0 && srcLen > 0) {
      h = fnv1aHash64(srcPtr, srcLen, h);
    }
    return h;
  }

  export peek(fpPtr: usize, fpLen: i32, enginePtr: usize, engineLen: i32): ProofKeyId {
    let fpId: i32 = stringInternerIntern(this.internerPtr, fpPtr, fpLen);
    let engId: i32 = stringInternerIntern(this.internerPtr, enginePtr, engineLen);
    let kh: u64 = fnv1aHashBytes(fpPtr, fpLen);
    kh = fnv1aMixU64(kh, 0x3A3A as u64);
    kh = fnv1aHash64(enginePtr, engineLen, kh);

    let mask: i32 = this.bucketCap - 1;
    let slot: i32 = (kh as i32) & mask;
    while (true) {
      let st: i32 = this.bucketStates[slot];
      if (st == PC_EMPTY) return (-1) as ProofKeyId;
      if (st == PC_FULL) {
        let idx: i32 = this.bucketSlots[slot];
        if (idx >= 0 && this.validFlags[idx] != 0 && this.keyHashes[idx] == kh) {
          if (this.fpStrIds[idx] == fpId && this.engineStrIds[idx] == engId) {
            return idx as ProofKeyId;
          }
        }
      }
      slot = (slot + 1) & mask;
    }
    return (-1) as ProofKeyId;
  }

  export lookup(fpPtr: usize, fpLen: i32, enginePtr: usize, engineLen: i32): ProofKeyId {
    let id: ProofKeyId = this.peek(fpPtr, fpLen, enginePtr, engineLen);
    let idx: i32 = id as i32;
    if (idx >= 0) {
      this.hitCounts[idx] = this.hitCounts[idx] + 1;
      this.totalHits = this.totalHits + 1;
    } else {
      this.totalMisses = this.totalMisses + 1;
    }
    return id;
  }

  export lookupHashed(fpHash: u64, engineId: i32): ProofKeyId {
    let kh: u64 = fnv1aMixU64(fpHash, engineId as u64);
    let mask: i32 = this.bucketCap - 1;
    let slot: i32 = (kh as i32) & mask;
    while (true) {
      let st: i32 = this.bucketStates[slot];
      if (st == PC_EMPTY) {
        this.totalMisses = this.totalMisses + 1;
        return (-1) as ProofKeyId;
      }
      if (st == PC_FULL) {
        let idx: i32 = this.bucketSlots[slot];
        if (idx >= 0 && this.validFlags[idx] != 0 && this.keyHashes[idx] == kh && this.engineStrIds[idx] == engineId) {
          this.hitCounts[idx] = this.hitCounts[idx] + 1;
          this.totalHits = this.totalHits + 1;
          return idx as ProofKeyId;
        }
      }
      slot = (slot + 1) & mask;
    }
    return (-1) as ProofKeyId;
  }

  export put(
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
    let fpId: i32 = stringInternerIntern(this.internerPtr, fpPtr, fpLen);
    let engId: i32 = stringInternerIntern(this.internerPtr, enginePtr, engineLen);
    let certId: i32 = stringInternerIntern(this.internerPtr, certPtr, certLen) if certPtr != 0 && certLen > 0 else -1;

    let kh: u64 = fnv1aHashBytes(fpPtr, fpLen);
    kh = fnv1aMixU64(kh, 0x3A3A as u64);
    kh = fnv1aHash64(enginePtr, engineLen, kh);

    return pcInsertRaw(this, fpId, engId, certId, kh, status, rigor, lo, hi);
  }

  export putHashed(
    fpHash: u64,
    engineId: i32,
    status: ProofStatus,
    rigor: ProofRigor,
    lo: f64,
    hi: f64,
  ): ProofKeyId {
    let kh: u64 = fnv1aMixU64(fpHash, engineId as u64);
    return pcInsertRaw(this, -1, engineId, -1, kh, status, rigor, lo, hi);
  }

  export invalidate(fpPtr: usize, fpLen: i32, enginePtr: usize, engineLen: i32): bool {
    let fpId: i32 = stringInternerIntern(this.internerPtr, fpPtr, fpLen);
    let engId: i32 = stringInternerIntern(this.internerPtr, enginePtr, engineLen);
    let kh: u64 = fnv1aHashBytes(fpPtr, fpLen);
    kh = fnv1aMixU64(kh, 0x3A3A as u64);
    kh = fnv1aHash64(enginePtr, engineLen, kh);

    let mask: i32 = this.bucketCap - 1;
    let slot: i32 = (kh as i32) & mask;
    while (true) {
      let st: i32 = this.bucketStates[slot];
      if (st == PC_EMPTY) return false;
      if (st == PC_FULL) {
        let idx: i32 = this.bucketSlots[slot];
        if (idx >= 0 && this.keyHashes[idx] == kh && this.fpStrIds[idx] == fpId && this.engineStrIds[idx] == engId) {
          this.validFlags[idx] = 0;
          this.bucketStates[slot] = PC_TOMB;
          this.bucketSlots[slot] = -1;
          this.activeCount = this.activeCount - 1;
          this.tombstones = this.tombstones + 1;
          return true;
        }
      }
      slot = (slot + 1) & mask;
    }
    return false;
  }

  export invalidateFingerprint(fpPtr: usize, fpLen: i32): i32 {
    let fpId: i32 = stringInternerIntern(this.internerPtr, fpPtr, fpLen);
    let removed: i32 = 0;
    for (let slot: i32 = 0; slot < this.bucketCap; slot += 1) {
      if (this.bucketStates[slot] == PC_FULL) {
        let idx: i32 = this.bucketSlots[slot];
        if (idx >= 0 && this.validFlags[idx] != 0 && this.fpStrIds[idx] == fpId) {
          this.validFlags[idx] = 0;
          this.bucketStates[slot] = PC_TOMB;
          this.bucketSlots[slot] = -1;
          this.activeCount = this.activeCount - 1;
          this.tombstones = this.tombstones + 1;
          removed += 1;
        }
      }
    }
    return removed;
  }

  export clear(): void {
    for (let i: i32 = 0; i < this.bucketCap; i += 1) {
      this.bucketStates[i] = PC_EMPTY;
      this.bucketSlots[i] = -1;
    }
    this.entryCount = 0;
    this.activeCount = 0;
    this.tombstones = 0;
  }

  export size(): i32 { return this.activeCount; }
  export hits(): i32 { return this.totalHits; }
  export misses(): i32 { return this.totalMisses; }

  export getStatus(id: ProofKeyId): ProofStatus {
    let i: i32 = id as i32;
    if (i < 0 || i >= this.entryCount || this.validFlags[i] == 0) return ProofStatus.Unknown;
    return this.statuses[i] as ProofStatus;
  }

  export getHits(id: ProofKeyId): i32 {
    let i: i32 = id as i32;
    if (i < 0 || i >= this.entryCount) return 0;
    return this.hitCounts[i];
  }

  export getEnclosure(id: ProofKeyId): Interval {
    let i: i32 = id as i32;
    if (i < 0 || i >= this.entryCount) return Interval.empty();
    return Interval.fromBounds(this.encLos[i], this.encHis[i]);
  }

  export exportJson(): usize {
    let b: StdBuf = stdBufNew(512);
    stdBufStr(b, "{\"schemaVersion\":\"1.0.0\",\"entries\":[" as ptr<u8>);
    let first: bool = true;
    for (let i: i32 = 0; i < this.entryCount; i += 1) {
      if (this.validFlags[i] == 0) continue;
      if (!first) stdBufByte(b, 44);
      first = false;
      stdBufStr(b, "{\"fingerprint\":\"" as ptr<u8>);
      let fpId: i32 = this.fpStrIds[i];
      if (fpId >= 0) {
        stdBufSlice(b, stringInternerPtr(this.internerPtr, fpId), stringInternerLen(this.internerPtr, fpId));
      } else {
        stdBufI32(b, this.keyHashes[i] as i32);
      }
      stdBufStr(b, "\",\"engine\":\"" as ptr<u8>);
      let eId: i32 = this.engineStrIds[i];
      if (eId >= 0) {
        stdBufSlice(b, stringInternerPtr(this.internerPtr, eId), stringInternerLen(this.internerPtr, eId));
      }
      stdBufStr(b, "\",\"hitCount\":" as ptr<u8>);
      stdBufI32(b, this.hitCounts[i]);
      stdBufByte(b, 125);
    }
    stdBufStr(b, "]}" as ptr<u8>);
    return b;
  }
}

export function pcGrowEntries(pc: ptr<ProofCache>): void {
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

export function pcRehash(pc: ptr<ProofCache>, newBCap: i32): void {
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

export function pcInsertRaw(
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
    let nextBCap: i32 = pc.bucketCap * 2 if (pc.activeCount * 2 > pc.bucketCap) else (64 if pc.bucketCap < 64 else pc.bucketCap * 2);
    pcRehash(pc, nextBCap);
  }
  let mask: i32 = pc.bucketCap - 1;
  let slot: i32 = (kh as i32) & mask;
  let firstTomb: i32 = -1;
  while (true) {
    let st: i32 = pc.bucketStates[slot];
    if (st == PC_EMPTY) {
      let targetSlot: i32 = firstTomb if firstTomb >= 0 else slot;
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

  export create(initCap: i32): ptr<PolyglotExprArena> {
    let c: i32 = initCap if initCap > 16 else 64;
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

  export internVar(namePtr: usize, nameLen: i32): i32 {
    return stringInternerIntern(this.internerPtr, namePtr, nameLen);
  }

  export addConst(val: f64): ExprNodeId {
    let id: i32 = peaPush(this, PolyExprKind.Const as i32, -1, -1, -1, val);
    return id as ExprNodeId;
  }

  export addVarId(varId: i32): ExprNodeId {
    let id: i32 = peaPush(this, PolyExprKind.Var as i32, -1, -1, varId, 0.0);
    return id as ExprNodeId;
  }

  export addVar(namePtr: usize, nameLen: i32): ExprNodeId {
    let vid: i32 = this.internVar(namePtr, nameLen);
    return this.addVarId(vid);
  }

  export addUnary(kind: PolyExprKind, child: ExprNodeId): ExprNodeId {
    let id: i32 = peaPush(this, kind as i32, child as i32, -1, -1, 0.0);
    return id as ExprNodeId;
  }

  export addBinary(kind: PolyExprKind, left: ExprNodeId, right: ExprNodeId): ExprNodeId {
    let id: i32 = peaPush(this, kind as i32, left as i32, right as i32, -1, 0.0);
    return id as ExprNodeId;
  }

  export evalPoint(id: ExprNodeId, varVals: ptr<f64>, nVars: i32): f64 {
    return peaEvalPoint(this, id as i32, varVals, nVars);
  }

  export evalInterval(id: ExprNodeId, loArr: ptr<f64>, hiArr: ptr<f64>, nVars: i32): Interval {
    return peaEvalInterval(this, id as i32, loArr, hiArr, nVars);
  }

  export parseExpr(strPtr: usize, strLen: i32): ExprNodeId {
    let posPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    posPtr[0] = 0;
    let errPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
    errPtr[0] = 0;
    let res: i32 = peaParseAddSub(this, strPtr, strLen, posPtr, errPtr);
    peaSkipWs(strPtr, strLen, posPtr);
    if (errPtr[0] != 0 || posPtr[0] < strLen) return (-1) as ExprNodeId;
    return res as ExprNodeId;
  }
}

export function peaPush(a: ptr<PolyglotExprArena>, kind: i32, left: i32, right: i32, varId: i32, val: f64): i32 {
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
export function peaEvalPoint(a: ptr<PolyglotExprArena>, idx: i32, varVals: ptr<f64>, nVars: i32): f64 {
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
export function peaEvalInterval(a: ptr<PolyglotExprArena>, idx: i32, loArr: ptr<f64>, hiArr: ptr<f64>, nVars: i32): Interval {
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
export function peaEvalIntervalDeriv(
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
    outDer[0] = Interval.fromPoint(1.0 if vid == diffVid else 0.0);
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
export function isExprDigit(c: i32): bool { return c >= 48 && c <= 57; }

@no_gc
export function isExprIdentStart(c: i32): bool {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c == 95 || c == 36;
}

@no_gc
export function isExprIdentPart(c: i32): bool {
  return isExprIdentStart(c) || isExprDigit(c) || c == 46;
}

@no_gc
export function peaSkipWs(p: usize, len: i32, posPtr: ptr<i32>): void {
  let i: i32 = posPtr[0];
  while (i < len) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i += 1;
    else break;
  }
  posPtr[0] = i;
}

export function peaParseAddSub(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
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
      let k: i32 = (PolyExprKind.Add as i32) if c == 43 else (PolyExprKind.Sub as i32);
      left = peaPush(a, k, left, right, -1, 0.0);
    } else {
      break;
    }
  }
  return left;
}

export function peaParseMulDiv(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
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
      let k: i32 = (PolyExprKind.Mul as i32) if c == 42 else (PolyExprKind.Div as i32);
      left = peaPush(a, k, left, right, -1, 0.0);
    } else {
      break;
    }
  }
  return left;
}

export function peaParseUnary(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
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

export function peaParsePower(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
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

export function peaParsePrimary(a: ptr<PolyglotExprArena>, p: usize, len: i32, posPtr: ptr<i32>, errPtr: ptr<i32>): i32 {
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
        let eFactor: f64 = powF64(10.0, (-expVal if negExp else expVal) as f64);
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

