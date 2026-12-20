// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical SoA Structured SSA MIR container (`MirModule`, `MirFunc`).
// Zero generics, linear-memory SoA arrays, lazy verify/uncertainty side-tables.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import {
  AS_GENERIC,
  MIR_PRIM_TYPE_COUNT,
  MIR_TY_BOOL,
  MIR_TY_BV,
  MIR_TY_DIALECT,
  MIR_TY_DYN,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_FN,
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_LINEAR,
  MIR_TY_LOGIC4,
  MIR_TY_NDVIEW,
  MIR_TY_PTR,
  MIR_TY_REL,
  MIR_TY_RNG_KEY,
  MIR_TY_SLICE,
  MIR_TY_STRUCT,
  MIR_TY_TAGGED_UNION,
  MIR_TY_VEC,
  MIR_TY_VOID,
  TY_MIR_BOOL,
  TY_MIR_DYN,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_RNG_KEY,
  TY_MIR_U8,
  TY_MIR_VOID,
} from "./mir-types";

export function growI32(oldPtr: i32*, oldCount: i32, newCap: i32): i32* {
  let np = alloc((newCap as usize) * 4) as i32*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 4);
  }
  return np;
}

export function growI64(oldPtr: i64*, oldCount: i32, newCap: i32): i64* {
  let np = alloc((newCap as usize) * 8) as i64*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 8);
  }
  return np;
}

export function growU16(oldPtr: u16*, oldCount: i32, newCap: i32): u16* {
  let np = alloc((newCap as usize) * 2) as u16*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 2);
  }
  return np;
}

export function growU8(oldPtr: u8*, oldCount: i32, newCap: i32): u8* {
  let np = alloc(newCap as usize) as u8*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, oldCount as usize);
  }
  return np;
}

export function growUsize(oldPtr: usize*, oldCount: i32, newCap: i32): usize* {
  let sz = sizeof(usize);
  let np = alloc((newCap as usize) * sz) as usize*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * sz);
  }
  return np;
}

export function mirNextCap(cur: i32, need: i32, minCap: i32): i32 {
  let c = cur if cur >= minCap else minCap;
  while (c < need) c = c * 2;
  return c;
}

// ─── MirFunc: Per-Function SoA Regions, Blocks, Insts, Values & Side-Tables ─
export class MirFunc {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  sigTy: i32;
  retTy: i32;
  linkage: i32;
  cc: i32;
  effectMask: i32;
  rootRegion: i32;
  paramValStart: i32;
  paramCount: i32;
  canonicalSha256: String;
  impModPtr: usize;
  impModLen: i32;
  impSymPtr: usize;
  impSymLen: i32;
  wgSizeX: i32;
  wgSizeY: i32;
  wgSizeZ: i32;

  // Regions SoA
  regCount: i32;
  regCap: i32;
  regKind: i32*;
  regParent: i32*;
  regFirstBlock: i32*;
  regBlockCount: i32*;
  regMetaIdx: i32*;
  regEffectMask: i32*;
  regUniformity: i32*;
  regDialectId: i32*;

  // Blocks SoA
  blkCount: i32;
  blkCap: i32;
  blkRegionId: i32*;
  blkFirstInst: i32*;
  blkLastInst: i32*;
  blkInstCount: i32*;
  blkParamStart: i32*;
  blkParamCount: i32*;
  blkTermOp: i32*;
  blkCondVal: i32*;
  blkRetVal: i32*;
  blkSucc0: i32*;
  blkSucc1: i32*;
  blkArg0Start: i32*;
  blkArg0Count: i32*;
  blkArg1Start: i32*;
  blkArg1Count: i32*;
  blkSwitchStart: i32*;
  blkSwitchCount: i32*;
  blkPredStart: i32*;
  blkPredCount: i32*;
  blkIdom: i32*;
  blkLoopDepth: i32*;
  blkLoopHeader: i32*;

  // Instructions SoA
  instCount: i32;
  instCap: i32;
  instOp: u16*;
  instFlags: u16*;
  instTy: i32*;
  instDstVal: i32*;
  instArgStart: i32*;
  instArgCount: u16*;
  instExtra: i32*;
  instLocId: i32*;
  instImm64: i64*;
  instBlockId: i32*;
  instPrev: i32*;
  instNext: i32*;

  // Flat operand & block-param pool
  argCount: i32;
  argCap: i32;
  argPool: i32*;

  // Switch case pool
  switchCount: i32;
  switchCap: i32;
  switchVals: i64*;
  switchTargets: i32*;

  // Values + ValMeta SoA
  valCount: i32;
  valCap: i32;
  valTy: i32*;
  valDefInst: i32*;
  valDefBlock: i32*;
  valIsParam: u8*;
  valAliasRegion: i32*;
  valAddrSpace: u8*;
  valUniformity: u8*;
  valSecLabel: u8*;
  valFlags: i32*;

  // Lazy VerifyMeta SoA (allocated only on demand)
  hasVerifyMeta: i32;
  vmCap: i32;
  vmUnitDimId: i32*;
  vmIntervalId: i32*;
  vmZonoId: i32*;
  vmDistId: i32*;
  vmCertId: i32*;
  vmGhostPredId: i32*;

  // Lazy UncertaintyMeta SoA (allocated only on demand)
  hasUncertMeta: i32;
  umCap: i32;
  umLoBits: i64*;
  umHiBits: i64*;
  umDistKind: u8*;

  // CFG / Dominator / Loop analysis caches
  rpoCount: i32;
  rpoCap: i32;
  rpo: i32*;
  rpoPos: i32*;
  predCount: i32;
  predCap: i32;
  preds: i32*;
  cfgDirty: i32;

  constructor(id: i32, namePtr: usize, nameLen: i32, sigTy: i32, retTy: i32, linkage: i32, cc: i32, effectMask: i32) {
    this.id = id;
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.sigTy = sigTy;
    this.retTy = retTy;
    this.linkage = linkage;
    this.cc = cc;
    this.effectMask = effectMask;
    this.rootRegion = -1;
    this.paramValStart = 0;
    this.paramCount = 0;
    this.canonicalSha256 = "";
    this.impModPtr = 0;
    this.impModLen = 0;
    this.impSymPtr = 0;
    this.impSymLen = 0;
    this.wgSizeX = 0;
    this.wgSizeY = 0;
    this.wgSizeZ = 0;

    this.regCap = 8;
    this.regCount = 0;
    this.regKind = alloc(8 * 4) as i32*;
    this.regParent = alloc(8 * 4) as i32*;
    this.regFirstBlock = alloc(8 * 4) as i32*;
    this.regBlockCount = alloc(8 * 4) as i32*;
    this.regMetaIdx = alloc(8 * 4) as i32*;
    this.regEffectMask = alloc(8 * 4) as i32*;
    this.regUniformity = alloc(8 * 4) as i32*;
    this.regDialectId = alloc(8 * 4) as i32*;

    this.blkCap = 16;
    this.blkCount = 0;
    this.blkRegionId = alloc(16 * 4) as i32*;
    this.blkFirstInst = alloc(16 * 4) as i32*;
    this.blkLastInst = alloc(16 * 4) as i32*;
    this.blkInstCount = alloc(16 * 4) as i32*;
    this.blkParamStart = alloc(16 * 4) as i32*;
    this.blkParamCount = alloc(16 * 4) as i32*;
    this.blkTermOp = alloc(16 * 4) as i32*;
    this.blkCondVal = alloc(16 * 4) as i32*;
    this.blkRetVal = alloc(16 * 4) as i32*;
    this.blkSucc0 = alloc(16 * 4) as i32*;
    this.blkSucc1 = alloc(16 * 4) as i32*;
    this.blkArg0Start = alloc(16 * 4) as i32*;
    this.blkArg0Count = alloc(16 * 4) as i32*;
    this.blkArg1Start = alloc(16 * 4) as i32*;
    this.blkArg1Count = alloc(16 * 4) as i32*;
    this.blkSwitchStart = alloc(16 * 4) as i32*;
    this.blkSwitchCount = alloc(16 * 4) as i32*;
    this.blkPredStart = alloc(16 * 4) as i32*;
    this.blkPredCount = alloc(16 * 4) as i32*;
    this.blkIdom = alloc(16 * 4) as i32*;
    this.blkLoopDepth = alloc(16 * 4) as i32*;
    this.blkLoopHeader = alloc(16 * 4) as i32*;

    this.instCap = 64;
    this.instCount = 0;
    this.instOp = alloc(64 * 2) as u16*;
    this.instFlags = alloc(64 * 2) as u16*;
    this.instTy = alloc(64 * 4) as i32*;
    this.instDstVal = alloc(64 * 4) as i32*;
    this.instArgStart = alloc(64 * 4) as i32*;
    this.instArgCount = alloc(64 * 2) as u16*;
    this.instExtra = alloc(64 * 4) as i32*;
    this.instLocId = alloc(64 * 4) as i32*;
    this.instImm64 = alloc(64 * 8) as i64*;
    this.instBlockId = alloc(64 * 4) as i32*;
    this.instPrev = alloc(64 * 4) as i32*;
    this.instNext = alloc(64 * 4) as i32*;

    this.argCap = 128;
    this.argCount = 0;
    this.argPool = alloc(128 * 4) as i32*;

    this.switchCap = 8;
    this.switchCount = 0;
    this.switchVals = alloc(8 * 8) as i64*;
    this.switchTargets = alloc(8 * 4) as i32*;

    this.valCap = 64;
    this.valCount = 0;
    this.valTy = alloc(64 * 4) as i32*;
    this.valDefInst = alloc(64 * 4) as i32*;
    this.valDefBlock = alloc(64 * 4) as i32*;
    this.valIsParam = alloc(64) as u8*;
    this.valAliasRegion = alloc(64 * 4) as i32*;
    this.valAddrSpace = alloc(64) as u8*;
    this.valUniformity = alloc(64) as u8*;
    this.valSecLabel = alloc(64) as u8*;
    this.valFlags = alloc(64 * 4) as i32*;

    this.hasVerifyMeta = 0;
    this.vmCap = 0;
    this.vmUnitDimId = 0 as i32*;
    this.vmIntervalId = 0 as i32*;
    this.vmZonoId = 0 as i32*;
    this.vmDistId = 0 as i32*;
    this.vmCertId = 0 as i32*;
    this.vmGhostPredId = 0 as i32*;

    this.hasUncertMeta = 0;
    this.umCap = 0;
    this.umLoBits = 0 as i64*;
    this.umHiBits = 0 as i64*;
    this.umDistKind = 0 as u8*;

    this.rpoCount = 0;
    this.rpoCap = 0;
    this.rpo = 0 as i32*;
    this.rpoPos = 0 as i32*;
    this.predCount = 0;
    this.predCap = 0;
    this.preds = 0 as i32*;
    this.cfgDirty = 1;
  }

  nameView(): String {
    return String.new(this.namePtr, this.nameLen as isize);
  }

  ensureRegCap(need: i32): void {
    if (need <= this.regCap) return;
    let nc = mirNextCap(this.regCap, need, 8);
    this.regKind = growI32(this.regKind, this.regCount, nc);
    this.regParent = growI32(this.regParent, this.regCount, nc);
    this.regFirstBlock = growI32(this.regFirstBlock, this.regCount, nc);
    this.regBlockCount = growI32(this.regBlockCount, this.regCount, nc);
    this.regMetaIdx = growI32(this.regMetaIdx, this.regCount, nc);
    this.regEffectMask = growI32(this.regEffectMask, this.regCount, nc);
    this.regUniformity = growI32(this.regUniformity, this.regCount, nc);
    this.regDialectId = growI32(this.regDialectId, this.regCount, nc);
    this.regCap = nc;
  }

  ensureBlkCap(need: i32): void {
    if (need <= this.blkCap) return;
    let nc = mirNextCap(this.blkCap, need, 16);
    this.blkRegionId = growI32(this.blkRegionId, this.blkCount, nc);
    this.blkFirstInst = growI32(this.blkFirstInst, this.blkCount, nc);
    this.blkLastInst = growI32(this.blkLastInst, this.blkCount, nc);
    this.blkInstCount = growI32(this.blkInstCount, this.blkCount, nc);
    this.blkParamStart = growI32(this.blkParamStart, this.blkCount, nc);
    this.blkParamCount = growI32(this.blkParamCount, this.blkCount, nc);
    this.blkTermOp = growI32(this.blkTermOp, this.blkCount, nc);
    this.blkCondVal = growI32(this.blkCondVal, this.blkCount, nc);
    this.blkRetVal = growI32(this.blkRetVal, this.blkCount, nc);
    this.blkSucc0 = growI32(this.blkSucc0, this.blkCount, nc);
    this.blkSucc1 = growI32(this.blkSucc1, this.blkCount, nc);
    this.blkArg0Start = growI32(this.blkArg0Start, this.blkCount, nc);
    this.blkArg0Count = growI32(this.blkArg0Count, this.blkCount, nc);
    this.blkArg1Start = growI32(this.blkArg1Start, this.blkCount, nc);
    this.blkArg1Count = growI32(this.blkArg1Count, this.blkCount, nc);
    this.blkSwitchStart = growI32(this.blkSwitchStart, this.blkCount, nc);
    this.blkSwitchCount = growI32(this.blkSwitchCount, this.blkCount, nc);
    this.blkPredStart = growI32(this.blkPredStart, this.blkCount, nc);
    this.blkPredCount = growI32(this.blkPredCount, this.blkCount, nc);
    this.blkIdom = growI32(this.blkIdom, this.blkCount, nc);
    this.blkLoopDepth = growI32(this.blkLoopDepth, this.blkCount, nc);
    this.blkLoopHeader = growI32(this.blkLoopHeader, this.blkCount, nc);
    this.blkCap = nc;
  }

  ensureInstCap(need: i32): void {
    if (need <= this.instCap) return;
    let nc = mirNextCap(this.instCap, need, 64);
    this.instOp = growU16(this.instOp, this.instCount, nc);
    this.instFlags = growU16(this.instFlags, this.instCount, nc);
    this.instTy = growI32(this.instTy, this.instCount, nc);
    this.instDstVal = growI32(this.instDstVal, this.instCount, nc);
    this.instArgStart = growI32(this.instArgStart, this.instCount, nc);
    this.instArgCount = growU16(this.instArgCount, this.instCount, nc);
    this.instExtra = growI32(this.instExtra, this.instCount, nc);
    this.instLocId = growI32(this.instLocId, this.instCount, nc);
    this.instImm64 = growI64(this.instImm64, this.instCount, nc);
    this.instBlockId = growI32(this.instBlockId, this.instCount, nc);
    this.instPrev = growI32(this.instPrev, this.instCount, nc);
    this.instNext = growI32(this.instNext, this.instCount, nc);
    this.instCap = nc;
  }

  ensureArgCap(need: i32): void {
    if (need <= this.argCap) return;
    let nc = mirNextCap(this.argCap, need, 128);
    this.argPool = growI32(this.argPool, this.argCount, nc);
    this.argCap = nc;
  }

  ensureSwitchCap(need: i32): void {
    if (need <= this.switchCap) return;
    let nc = mirNextCap(this.switchCap, need, 8);
    this.switchVals = growI64(this.switchVals, this.switchCount, nc);
    this.switchTargets = growI32(this.switchTargets, this.switchCount, nc);
    this.switchCap = nc;
  }

  ensureValCap(need: i32): void {
    if (need > this.valCap) {
      let nc = mirNextCap(this.valCap, need, 64);
      this.valTy = growI32(this.valTy, this.valCount, nc);
      this.valDefInst = growI32(this.valDefInst, this.valCount, nc);
      this.valDefBlock = growI32(this.valDefBlock, this.valCount, nc);
      this.valIsParam = growU8(this.valIsParam, this.valCount, nc);
      this.valAliasRegion = growI32(this.valAliasRegion, this.valCount, nc);
      this.valAddrSpace = growU8(this.valAddrSpace, this.valCount, nc);
      this.valUniformity = growU8(this.valUniformity, this.valCount, nc);
      this.valSecLabel = growU8(this.valSecLabel, this.valCount, nc);
      this.valFlags = growI32(this.valFlags, this.valCount, nc);
      this.valCap = nc;
    }
    if (this.hasVerifyMeta != 0 && need > this.vmCap) {
      let oldCap = this.vmCap;
      let nc = mirNextCap(oldCap, need, this.valCap);
      this.vmUnitDimId = growI32(this.vmUnitDimId, oldCap, nc);
      this.vmIntervalId = growI32(this.vmIntervalId, oldCap, nc);
      this.vmZonoId = growI32(this.vmZonoId, oldCap, nc);
      this.vmDistId = growI32(this.vmDistId, oldCap, nc);
      this.vmCertId = growI32(this.vmCertId, oldCap, nc);
      this.vmGhostPredId = growI32(this.vmGhostPredId, oldCap, nc);
      for (let i = oldCap; i < nc; i += 1) {
        this.vmUnitDimId[i] = 0;
        this.vmIntervalId[i] = 0;
        this.vmZonoId[i] = 0;
        this.vmDistId[i] = 0;
        this.vmCertId[i] = 0;
        this.vmGhostPredId[i] = 0;
      }
      this.vmCap = nc;
    }
    if (this.hasUncertMeta != 0 && need > this.umCap) {
      let oldCap = this.umCap;
      let nc = mirNextCap(oldCap, need, this.valCap);
      this.umLoBits = growI64(this.umLoBits, oldCap, nc);
      this.umHiBits = growI64(this.umHiBits, oldCap, nc);
      this.umDistKind = growU8(this.umDistKind, oldCap, nc);
      for (let i = oldCap; i < nc; i += 1) {
        this.umLoBits[i] = 0 as i64;
        this.umHiBits[i] = 0 as i64;
        this.umDistKind[i] = 0u8;
      }
      this.umCap = nc;
    }
  }

  ensureVerifyMeta(): void {
    if (this.hasVerifyMeta != 0 && this.vmCap >= this.valCap) return;
    let oldCap = this.vmCap;
    let nc = this.valCap if this.valCap >= 64 else 64;
    this.vmUnitDimId = growI32(this.vmUnitDimId, oldCap, nc);
    this.vmIntervalId = growI32(this.vmIntervalId, oldCap, nc);
    this.vmZonoId = growI32(this.vmZonoId, oldCap, nc);
    this.vmDistId = growI32(this.vmDistId, oldCap, nc);
    this.vmCertId = growI32(this.vmCertId, oldCap, nc);
    this.vmGhostPredId = growI32(this.vmGhostPredId, oldCap, nc);
    for (let i = oldCap; i < nc; i += 1) {
      this.vmUnitDimId[i] = 0;
      this.vmIntervalId[i] = 0;
      this.vmZonoId[i] = 0;
      this.vmDistId[i] = 0;
      this.vmCertId[i] = 0;
      this.vmGhostPredId[i] = 0;
    }
    this.vmCap = nc;
    this.hasVerifyMeta = 1;
  }

  ensureUncertMeta(): void {
    if (this.hasUncertMeta != 0 && this.umCap >= this.valCap) return;
    let oldCap = this.umCap;
    let nc = this.valCap if this.valCap >= 64 else 64;
    this.umLoBits = growI64(this.umLoBits, oldCap, nc);
    this.umHiBits = growI64(this.umHiBits, oldCap, nc);
    this.umDistKind = growU8(this.umDistKind, oldCap, nc);
    for (let i = oldCap; i < nc; i += 1) {
      this.umLoBits[i] = 0 as i64;
      this.umHiBits[i] = 0 as i64;
      this.umDistKind[i] = 0u8;
    }
    this.umCap = nc;
    this.hasUncertMeta = 1;
  }

  pushArg(v: i32): i32 {
    let idx = this.argCount;
    this.ensureArgCap(idx + 1);
    this.argPool[idx] = v;
    this.argCount = idx + 1;
    return idx;
  }

  pushSwitchCase(val: i64, targetBlk: i32): i32 {
    let idx = this.switchCount;
    this.ensureSwitchCap(idx + 1);
    this.switchVals[idx] = val;
    this.switchTargets[idx] = targetBlk;
    this.switchCount = idx + 1;
    return idx;
  }
}

// ─── MirModule: Top-Level Module SoA Tables ──────────────────────────────────
export class MirModule {
  // Types SoA
  tyCount: i32;
  tyCap: i32;
  tyKind: i32*;
  tyBits: i32*;
  tyElem: i32*;
  tyLenOrRank: i32*;
  tyAddrSpace: i32*;
  tyExtraStart: i32*;
  tyExtraCount: i32*;

  tyExtraUsed: i32;
  tyExtraCap: i32;
  tyExtra: i32*;

  // Structs SoA
  structCount: i32;
  structCap: i32;
  structNamePtr: usize*;
  structNameLen: i32*;
  structSize: i32*;
  structAlign: i32*;
  structRepr: i32*;
  structIsValue: u8*;
  structIsManaged: u8*;
  structFieldStart: i32*;
  structFieldCount: i32*;

  // Struct Fields SoA
  fieldCount: i32;
  fieldCap: i32;
  fieldNamePtr: usize*;
  fieldNameLen: i32*;
  fieldTy: i32*;
  fieldOffset: i32*;
  fieldSize: i32*;

  // Globals SoA
  globalCount: i32;
  globalCap: i32;
  globalNamePtr: usize*;
  globalNameLen: i32*;
  globalTy: i32*;
  globalInitKind: u8*;   // 0=zero, 1=int/bits, 2=floatBits
  globalInitBits: i64*;
  globalAddrSpace: u8*;
  globalLinkage: u8*;
  globalIsConst: u8*;

  // Strings SoA
  strCount: i32;
  strCap: i32;
  strPtr: usize*;
  strLen: i32*;
  strOffset: i32*;
  dataLen: i32;

  // Certs SoA (1-based CertId when referenced by values/guards)
  certCount: i32;
  certCap: i32;
  certKind: u8*;
  certValid: u8*;
  certLocId: i32*;

  // Locs SoA (loc 0 = unknown)
  locCount: i32;
  locCap: i32;
  locFileId: i32*;
  locLine: i32*;
  locCol: i32*;
  locInlinedFrom: i32*;

  // Functions table
  fnCount: i32;
  fnCap: i32;
  fnPtrs: usize*;

  constructor() {
    this.tyCap = 64;
    this.tyCount = 0;
    this.tyKind = alloc(64 * 4) as i32*;
    this.tyBits = alloc(64 * 4) as i32*;
    this.tyElem = alloc(64 * 4) as i32*;
    this.tyLenOrRank = alloc(64 * 4) as i32*;
    this.tyAddrSpace = alloc(64 * 4) as i32*;
    this.tyExtraStart = alloc(64 * 4) as i32*;
    this.tyExtraCount = alloc(64 * 4) as i32*;
    this.tyExtraCap = 64;
    this.tyExtraUsed = 0;
    this.tyExtra = alloc(64 * 4) as i32*;

    this.structCap = 32;
    this.structCount = 0;
    this.structNamePtr = alloc(32 * sizeof(usize)) as usize*;
    this.structNameLen = alloc(32 * 4) as i32*;
    this.structSize = alloc(32 * 4) as i32*;
    this.structAlign = alloc(32 * 4) as i32*;
    this.structRepr = alloc(32 * 4) as i32*;
    this.structIsValue = alloc(32) as u8*;
    this.structIsManaged = alloc(32) as u8*;
    for (let si0 = 0; si0 < 32; si0 += 1) {
      this.structIsValue[si0] = 0u8;
      this.structIsManaged[si0] = 0u8;
    }
    this.structFieldStart = alloc(32 * 4) as i32*;
    this.structFieldCount = alloc(32 * 4) as i32*;

    this.fieldCap = 64;
    this.fieldCount = 0;
    this.fieldNamePtr = alloc(64 * sizeof(usize)) as usize*;
    this.fieldNameLen = alloc(64 * 4) as i32*;
    this.fieldTy = alloc(64 * 4) as i32*;
    this.fieldOffset = alloc(64 * 4) as i32*;
    this.fieldSize = alloc(64 * 4) as i32*;

    this.globalCap = 32;
    this.globalCount = 0;
    this.globalNamePtr = alloc(32 * sizeof(usize)) as usize*;
    this.globalNameLen = alloc(32 * 4) as i32*;
    this.globalTy = alloc(32 * 4) as i32*;
    this.globalInitKind = alloc(32) as u8*;
    this.globalInitBits = alloc(32 * 8) as i64*;
    this.globalAddrSpace = alloc(32) as u8*;
    this.globalLinkage = alloc(32) as u8*;
    this.globalIsConst = alloc(32) as u8*;

    this.strCap = 32;
    this.strCount = 0;
    this.strPtr = alloc(32 * sizeof(usize)) as usize*;
    this.strLen = alloc(32 * 4) as i32*;
    this.strOffset = alloc(32 * 4) as i32*;
    this.dataLen = 0;

    this.certCap = 16;
    this.certCount = 0;
    this.certKind = alloc(16) as u8*;
    this.certValid = alloc(16) as u8*;
    this.certLocId = alloc(16 * 4) as i32*;

    this.locCap = 64;
    this.locCount = 0;
    this.locFileId = alloc(64 * 4) as i32*;
    this.locLine = alloc(64 * 4) as i32*;
    this.locCol = alloc(64 * 4) as i32*;
    this.locInlinedFrom = alloc(64 * 4) as i32*;

    this.fnCap = 32;
    this.fnCount = 0;
    this.fnPtrs = alloc(32 * sizeof(usize)) as usize*;

    this.initPrimitiveTypes();
    // loc 0 = unknown
    this.addLoc(0, 0, 0, -1);
  }

  private pushRawType(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32, extraCount: i32): i32 {
    let id = this.tyCount;
    if (id + 1 > this.tyCap) {
      let nc = mirNextCap(this.tyCap, id + 1, 64);
      this.tyKind = growI32(this.tyKind, this.tyCount, nc);
      this.tyBits = growI32(this.tyBits, this.tyCount, nc);
      this.tyElem = growI32(this.tyElem, this.tyCount, nc);
      this.tyLenOrRank = growI32(this.tyLenOrRank, this.tyCount, nc);
      this.tyAddrSpace = growI32(this.tyAddrSpace, this.tyCount, nc);
      this.tyExtraStart = growI32(this.tyExtraStart, this.tyCount, nc);
      this.tyExtraCount = growI32(this.tyExtraCount, this.tyCount, nc);
      this.tyCap = nc;
    }
    this.tyKind[id] = kind;
    this.tyBits[id] = bits;
    this.tyElem[id] = elem;
    this.tyLenOrRank[id] = lenOrRank;
    this.tyAddrSpace[id] = addrSpace;
    this.tyExtraStart[id] = extraStart;
    this.tyExtraCount[id] = extraCount;
    this.tyCount = id + 1;
    return id;
  }

  private initPrimitiveTypes(): void {
    // IDs 0..19 MUST match TY_MIR_* constants in mir-types.ms
    this.pushRawType(MIR_TY_VOID, 0, 0, 0, 0, 0, 0);          // 0 VOID
    this.pushRawType(MIR_TY_BOOL, 1, 0, 0, 0, 0, 0);          // 1 BOOL
    this.pushRawType(MIR_TY_INT, 8, 0, 1, 0, 0, 0);           // 2 I8
    this.pushRawType(MIR_TY_INT, 8, 0, 0, 0, 0, 0);           // 3 U8
    this.pushRawType(MIR_TY_INT, 16, 0, 1, 0, 0, 0);          // 4 I16
    this.pushRawType(MIR_TY_INT, 16, 0, 0, 0, 0, 0);          // 5 U16
    this.pushRawType(MIR_TY_INT, 32, 0, 1, 0, 0, 0);          // 6 I32
    this.pushRawType(MIR_TY_INT, 32, 0, 0, 0, 0, 0);          // 7 U32
    this.pushRawType(MIR_TY_INT, 64, 0, 1, 0, 0, 0);          // 8 I64
    this.pushRawType(MIR_TY_INT, 64, 0, 0, 0, 0, 0);          // 9 U64
    this.pushRawType(MIR_TY_INT, 32, 0, 0, 1, 0, 0);          // 10 USIZE (distinct marker addrSpace=1)
    this.pushRawType(MIR_TY_F32, 32, 0, 0, 0, 0, 0);          // 11 F32
    this.pushRawType(MIR_TY_F64, 64, 0, 0, 0, 0, 0);          // 12 F64
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_U8, 16, 0, 0, 0);// 13 V128
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_F32, 4, 0, 0, 0);// 14 F32X4
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_F64, 2, 0, 0, 0);// 15 F64X2
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_I32, 4, 0, 0, 0);// 16 I32X4
    this.pushRawType(MIR_TY_PTR, 32, TY_MIR_U8, 0, AS_GENERIC, 0, 0); // 17 PTR_U8
    this.pushRawType(MIR_TY_RNG_KEY, 128, 0, 0, 0, 0, 0);     // 18 RNG_KEY
    this.pushRawType(MIR_TY_DYN, 64, 0, 0, 0, 0, 0);          // 19 DYN
  }

  pushTypeExtra(val: i32): i32 {
    let idx = this.tyExtraUsed;
    if (idx + 1 > this.tyExtraCap) {
      let nc = mirNextCap(this.tyExtraCap, idx + 1, 64);
      this.tyExtra = growI32(this.tyExtra, this.tyExtraUsed, nc);
      this.tyExtraCap = nc;
    }
    this.tyExtra[idx] = val;
    this.tyExtraUsed = idx + 1;
    return idx;
  }

  typeEquals(a: i32, b: i32): bool {
    if (a == b) return true;
    if (a < 0 || b < 0 || a >= this.tyCount || b >= this.tyCount) return false;
    if (this.tyKind[a] != this.tyKind[b]) return false;
    if (this.tyBits[a] != this.tyBits[b]) return false;
    if (this.tyElem[a] != this.tyElem[b]) return false;
    if (this.tyLenOrRank[a] != this.tyLenOrRank[b]) return false;
    if (this.tyAddrSpace[a] != this.tyAddrSpace[b]) return false;
    let ec = this.tyExtraCount[a];
    if (ec != this.tyExtraCount[b]) return false;
    if (ec == 0) return this.tyExtraStart[a] == this.tyExtraStart[b];
    let sa = this.tyExtraStart[a];
    let sb = this.tyExtraStart[b];
    for (let i = 0; i < ec; i += 1) {
      if (this.tyExtra[sa + i] != this.tyExtra[sb + i]) return false;
    }
    return true;
  }

  private findSimpleType(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32): i32 {
    for (let i = 0; i < this.tyCount; i += 1) {
      if (
        this.tyKind[i] == kind &&
        this.tyBits[i] == bits &&
        this.tyElem[i] == elem &&
        this.tyLenOrRank[i] == lenOrRank &&
        this.tyAddrSpace[i] == addrSpace &&
        this.tyExtraCount[i] == 0 &&
        this.tyExtraStart[i] == extraStart
      ) {
        return i;
      }
    }
    return -1;
  }

  private internExtraType(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32, extraCount: i32): i32 {
    for (let i = MIR_PRIM_TYPE_COUNT; i < this.tyCount; i += 1) {
      if (
        this.tyKind[i] == kind &&
        this.tyBits[i] == bits &&
        this.tyElem[i] == elem &&
        this.tyLenOrRank[i] == lenOrRank &&
        this.tyAddrSpace[i] == addrSpace &&
        this.tyExtraCount[i] == extraCount
      ) {
        let ok = true;
        let s0 = this.tyExtraStart[i];
        for (let j = 0; j < extraCount; j += 1) {
          if (this.tyExtra[s0 + j] != this.tyExtra[extraStart + j]) {
            ok = false;
            break;
          }
        }
        if (ok) return i;
      }
    }
    return this.pushRawType(kind, bits, elem, lenOrRank, addrSpace, extraStart, extraCount);
  }

  internIntType(bits: i32, signed: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_INT, bits, 0, signed, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_INT, bits, 0, signed, 0, 0, 0);
  }

  internBvType(bits: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_BV, bits, 0, 0, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_BV, bits, 0, 0, 0, 0, 0);
  }

  internLogic4Type(bits: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_LOGIC4, bits, 0, 0, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_LOGIC4, bits, 0, 0, 0, 0, 0);
  }

  internVecType(elemTy: i32, lanes: i32): i32 {
    let eb = this.tyBits[elemTy] if elemTy >= 0 && elemTy < this.tyCount else 32;
    let totalBits = (eb * lanes) if lanes > 0 else 0;
    let hit = this.findSimpleType(MIR_TY_VEC, totalBits, elemTy, lanes, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_VEC, totalBits, elemTy, lanes, 0, 0, 0);
  }

  internPtrType(elemTy: i32, addrSpace: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_PTR, 32, elemTy, 0, addrSpace, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_PTR, 32, elemTy, 0, addrSpace, 0, 0);
  }

  internSliceType(elemTy: i32, addrSpace: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_SLICE, 64, elemTy, 0, addrSpace, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_SLICE, 64, elemTy, 0, addrSpace, 0, 0);
  }

  internNdViewType(elemTy: i32, rank: i32, addrSpace: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_NDVIEW, 0, elemTy, rank, addrSpace, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_NDVIEW, 0, elemTy, rank, addrSpace, 0, 0);
  }

  internStructType(structIdx: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_STRUCT, 0, 0, 0, 0, structIdx);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_STRUCT, 0, 0, 0, 0, structIdx, 0);
  }

  internGcRefType(structIdx: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_GCREF, 0, 0, 0, 0, structIdx);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_GCREF, 0, 0, 0, 0, structIdx, 0);
  }

  internTaggedUnionType(extraStart: i32, extraCount: i32): i32 {
    return this.internExtraType(MIR_TY_TAGGED_UNION, 0, 0, 0, 0, extraStart, extraCount);
  }

  internRelType(extraStart: i32, extraCount: i32): i32 {
    return this.internExtraType(MIR_TY_REL, 0, 0, 0, 0, extraStart, extraCount);
  }

  internLinearType(innerTy: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_LINEAR, 0, innerTy, 0, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_LINEAR, 0, innerTy, 0, 0, 0, 0);
  }

  internFnType(retTy: i32, paramExtraStart: i32, paramCount: i32, cc: i32, effectMask: i32): i32 {
    return this.internExtraType(MIR_TY_FN, effectMask, retTy, 0, cc, paramExtraStart, paramCount);
  }

  internDialectType(dialectId: i32, customTypeId: i32): i32 {
    let hit = this.findSimpleType(MIR_TY_DIALECT, dialectId, 0, customTypeId, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_DIALECT, dialectId, 0, customTypeId, 0, 0, 0);
  }

  addRawTypeExact(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32, extraCount: i32): i32 {
    return this.pushRawType(kind, bits, elem, lenOrRank, addrSpace, extraStart, extraCount);
  }

  isIntOrBvType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    let k = this.tyKind[ty];
    return k == MIR_TY_INT || k == MIR_TY_BV;
  }

  isFloatType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    let k = this.tyKind[ty];
    return k == MIR_TY_F32 || k == MIR_TY_F64;
  }

  isPtrType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    return this.tyKind[ty] == MIR_TY_PTR;
  }

  isIntLikeType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    let k = this.tyKind[ty];
    return k == MIR_TY_BOOL || k == MIR_TY_INT || k == MIR_TY_BV || k == MIR_TY_PTR;
  }

  addStruct(namePtr: usize, nameLen: i32, size: i32, align: i32, repr: i32, isValue: i32): i32 {
    let id = this.structCount;
    if (id + 1 > this.structCap) {
      let nc = mirNextCap(this.structCap, id + 1, 32);
      this.structNamePtr = growUsize(this.structNamePtr, this.structCount, nc);
      this.structNameLen = growI32(this.structNameLen, this.structCount, nc);
      this.structSize = growI32(this.structSize, this.structCount, nc);
      this.structAlign = growI32(this.structAlign, this.structCount, nc);
      this.structRepr = growI32(this.structRepr, this.structCount, nc);
      this.structIsValue = growU8(this.structIsValue, this.structCount, nc);
      this.structIsManaged = growU8(this.structIsManaged, this.structCount, nc);
      for (let zi = this.structCount; zi < nc; zi += 1) {
        this.structIsValue[zi] = 0u8;
        this.structIsManaged[zi] = 0u8;
      }
      this.structFieldStart = growI32(this.structFieldStart, this.structCount, nc);
      this.structFieldCount = growI32(this.structFieldCount, this.structCount, nc);
      this.structCap = nc;
    }
    this.structNamePtr[id] = namePtr;
    this.structNameLen[id] = nameLen;
    this.structSize[id] = size;
    this.structAlign[id] = align;
    this.structRepr[id] = repr;
    this.structIsValue[id] = (1 if isValue != 0 else 0) as u8;
    this.structIsManaged[id] = 0u8;
    this.structFieldStart[id] = this.fieldCount;
    this.structFieldCount[id] = 0;
    this.structCount = id + 1;
    return id;
  }

  addStructField(structId: i32, namePtr: usize, nameLen: i32, ty: i32, offset: i32, size: i32): i32 {
    let fid = this.fieldCount;
    if (fid + 1 > this.fieldCap) {
      let nc = mirNextCap(this.fieldCap, fid + 1, 64);
      this.fieldNamePtr = growUsize(this.fieldNamePtr, this.fieldCount, nc);
      this.fieldNameLen = growI32(this.fieldNameLen, this.fieldCount, nc);
      this.fieldTy = growI32(this.fieldTy, this.fieldCount, nc);
      this.fieldOffset = growI32(this.fieldOffset, this.fieldCount, nc);
      this.fieldSize = growI32(this.fieldSize, this.fieldCount, nc);
      this.fieldCap = nc;
    }
    if (this.structFieldCount[structId] == 0) {
      this.structFieldStart[structId] = fid;
    }
    this.fieldNamePtr[fid] = namePtr;
    this.fieldNameLen[fid] = nameLen;
    this.fieldTy[fid] = ty;
    this.fieldOffset[fid] = offset;
    this.fieldSize[fid] = size;
    this.fieldCount = fid + 1;
    this.structFieldCount[structId] += 1;
    return fid;
  }

  addGlobal(namePtr: usize, nameLen: i32, ty: i32, initKind: i32, initBits: i64, addrSpace: i32, linkage: i32, isConst: i32): i32 {
    let id = this.globalCount;
    if (id + 1 > this.globalCap) {
      let nc = mirNextCap(this.globalCap, id + 1, 32);
      this.globalNamePtr = growUsize(this.globalNamePtr, this.globalCount, nc);
      this.globalNameLen = growI32(this.globalNameLen, this.globalCount, nc);
      this.globalTy = growI32(this.globalTy, this.globalCount, nc);
      this.globalInitKind = growU8(this.globalInitKind, this.globalCount, nc);
      this.globalInitBits = growI64(this.globalInitBits, this.globalCount, nc);
      this.globalAddrSpace = growU8(this.globalAddrSpace, this.globalCount, nc);
      this.globalLinkage = growU8(this.globalLinkage, this.globalCount, nc);
      this.globalIsConst = growU8(this.globalIsConst, this.globalCount, nc);
      this.globalCap = nc;
    }
    this.globalNamePtr[id] = namePtr;
    this.globalNameLen[id] = nameLen;
    this.globalTy[id] = ty;
    this.globalInitKind[id] = initKind as u8;
    this.globalInitBits[id] = initBits;
    this.globalAddrSpace[id] = addrSpace as u8;
    this.globalLinkage[id] = linkage as u8;
    this.globalIsConst[id] = (1 if isConst != 0 else 0) as u8;
    this.globalCount = id + 1;
    return id;
  }

  addStringWithOffset(ptr: usize, len: i32, offset: i32): i32 {
    let id = this.strCount;
    if (id + 1 > this.strCap) {
      let nc = mirNextCap(this.strCap, id + 1, 32);
      this.strPtr = growUsize(this.strPtr, this.strCount, nc);
      this.strLen = growI32(this.strLen, this.strCount, nc);
      this.strOffset = growI32(this.strOffset, this.strCount, nc);
      this.strCap = nc;
    }
    this.strPtr[id] = ptr;
    this.strLen[id] = len;
    this.strOffset[id] = offset;
    this.strCount = id + 1;
    let end = offset + len;
    if (end > this.dataLen) this.dataLen = end;
    return id;
  }

  addString(ptr: usize, len: i32): i32 {
    return this.addStringWithOffset(ptr, len, 0);
  }

  // Returns 1-based CertId so 0 unambiguously means "no certificate".
  addCert(kind: i32, valid: i32, locId: i32): i32 {
    let idx = this.certCount;
    if (idx + 1 > this.certCap) {
      let nc = mirNextCap(this.certCap, idx + 1, 16);
      this.certKind = growU8(this.certKind, this.certCount, nc);
      this.certValid = growU8(this.certValid, this.certCount, nc);
      this.certLocId = growI32(this.certLocId, this.certCount, nc);
      this.certCap = nc;
    }
    this.certKind[idx] = kind as u8;
    this.certValid[idx] = (1 if valid != 0 else 0) as u8;
    this.certLocId[idx] = locId;
    this.certCount = idx + 1;
    return idx + 1;
  }

  invalidateCert(certId: i32): void {
    if (certId > 0 && certId <= this.certCount) {
      this.certValid[certId - 1] = 0u8;
    }
  }

  addLoc(fileId: i32, line: i32, col: i32, inlinedFrom: i32): i32 {
    let id = this.locCount;
    if (id + 1 > this.locCap) {
      let nc = mirNextCap(this.locCap, id + 1, 64);
      this.locFileId = growI32(this.locFileId, this.locCount, nc);
      this.locLine = growI32(this.locLine, this.locCount, nc);
      this.locCol = growI32(this.locCol, this.locCount, nc);
      this.locInlinedFrom = growI32(this.locInlinedFrom, this.locCount, nc);
      this.locCap = nc;
    }
    this.locFileId[id] = fileId;
    this.locLine[id] = line;
    this.locCol[id] = col;
    this.locInlinedFrom[id] = inlinedFrom;
    this.locCount = id + 1;
    return id;
  }

  addFunc(fn: MirFunc): i32 {
    let id = this.fnCount;
    if (id + 1 > this.fnCap) {
      let nc = mirNextCap(this.fnCap, id + 1, 32);
      this.fnPtrs = growUsize(this.fnPtrs, this.fnCount, nc);
      this.fnCap = nc;
    }
    fn.id = id;
    this.fnPtrs[id] = fn as usize;
    this.fnCount = id + 1;
    return id;
  }

  getFunc(idx: i32): MirFunc {
    return this.fnPtrs[idx] as MirFunc;
  }
}
