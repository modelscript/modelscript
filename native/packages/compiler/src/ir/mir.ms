// SPDX-License-Identifier: AGPL-3.0-or-later
// Canonical SoA Structured SSA MIR container (`MirModule`, `MirFunc`).
// Zero generics, linear-memory SoA arrays, lazy verify/uncertainty side-tables.
import { alloc, scratchAllocPool } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { isFlat64 } from "../emit/config";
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
  TY_MIR_I16,
  TY_MIR_I32,
  TY_MIR_I64,
  TY_MIR_I8,
  TY_MIR_RNG_KEY,
  TY_MIR_U32,
  TY_MIR_U8,
  TY_MIR_VOID,
} from "./mir-types";

export function growI32(oldPtr: i32*, oldCount: i32, newCap: i32): i32* {
  unsafe { let np = alloc((newCap as usize) * 4) as i32*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 4);
  }
  return np; }
}

export function growI64(oldPtr: i64*, oldCount: i32, newCap: i32): i64* {
  unsafe { let np = alloc((newCap as usize) * 8) as i64*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 8);
  }
  return np; }
}

export function growU16(oldPtr: u16*, oldCount: i32, newCap: i32): u16* {
  unsafe { let np = alloc((newCap as usize) * 2) as u16*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 2);
  }
  return np; }
}

export function growU8(oldPtr: u8*, oldCount: i32, newCap: i32): u8* {
  unsafe { let np = alloc(newCap as usize) as u8*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, oldCount as usize);
  }
  return np; }
}

export function growUsize(oldPtr: usize*, oldCount: i32, newCap: i32): usize* {
  let sz = sizeof(usize);
  unsafe { let np = alloc((newCap as usize) * sz) as usize*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * sz);
  }
  return np; }
}

function growI32Pool(oldPtr: i32*, oldCount: i32, newCap: i32, usePool1: bool): i32* {
  let bytes = (newCap as usize) * 4;
  unsafe { let np = (scratchAllocPool(1, bytes) if usePool1 else alloc(bytes)) as i32*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 4);
  }
  return np; }
}

function growI64Pool(oldPtr: i64*, oldCount: i32, newCap: i32, usePool1: bool): i64* {
  let bytes = (newCap as usize) * 8;
  unsafe { let np = (scratchAllocPool(1, bytes) if usePool1 else alloc(bytes)) as i64*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 8);
  }
  return np; }
}

function growU16Pool(oldPtr: u16*, oldCount: i32, newCap: i32, usePool1: bool): u16* {
  let bytes = (newCap as usize) * 2;
  unsafe { let np = (scratchAllocPool(1, bytes) if usePool1 else alloc(bytes)) as u16*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCount as usize) * 2);
  }
  return np; }
}

function growU8Pool(oldPtr: u8*, oldCount: i32, newCap: i32, usePool1: bool): u8* {
  let bytes = newCap as usize;
  unsafe { let np = (scratchAllocPool(1, bytes) if usePool1 else alloc(bytes)) as u8*;
  if (oldCount > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, oldCount as usize);
  }
  return np; }
}

export function mirNextCap(cur: i32, need: i32, minCap: i32): i32 {
  let c = cur if cur >= minCap else minCap;
  while (c < need) {
    let step = (c >> 1) if c >= 128 else c;
    c = c + step;
  }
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
  fnFlags: i32;
  sectionPtr: usize;
  sectionLen: i32;
  linkNamePtr: usize;
  linkNameLen: i32;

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
  blkFlags: u8*;
  blkFlagsCap: i32;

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

  // Lazy side-table / staging flags
  usePool1: bool;
  hasInstLocs: i32;
  instLocCap: i32;
  hasValMeta: i32;
  valMetaCap: i32;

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
    this.fnFlags = 0;
    this.sectionPtr = 0;
    this.sectionLen = 0;
    this.linkNamePtr = 0;
    this.linkNameLen = 0;
    this.wgSizeX = 0;
    this.wgSizeY = 0;
    this.wgSizeZ = 0;

    this.regCap = 0;
    this.regCount = 0;
    this.regKind = 0 as i32*;
    this.regParent = 0 as i32*;
    this.regFirstBlock = 0 as i32*;
    this.regBlockCount = 0 as i32*;
    this.regMetaIdx = 0 as i32*;
    this.regEffectMask = 0 as i32*;
    this.regUniformity = 0 as i32*;
    this.regDialectId = 0 as i32*;

    this.blkCap = 0;
    this.blkCount = 0;
    this.blkRegionId = 0 as i32*;
    this.blkFirstInst = 0 as i32*;
    this.blkLastInst = 0 as i32*;
    this.blkInstCount = 0 as i32*;
    this.blkParamStart = 0 as i32*;
    this.blkParamCount = 0 as i32*;
    this.blkTermOp = 0 as i32*;
    this.blkCondVal = 0 as i32*;
    this.blkRetVal = 0 as i32*;
    this.blkSucc0 = 0 as i32*;
    this.blkSucc1 = 0 as i32*;
    this.blkArg0Start = 0 as i32*;
    this.blkArg0Count = 0 as i32*;
    this.blkArg1Start = 0 as i32*;
    this.blkArg1Count = 0 as i32*;
    this.blkSwitchStart = 0 as i32*;
    this.blkSwitchCount = 0 as i32*;
    this.blkPredStart = 0 as i32*;
    this.blkPredCount = 0 as i32*;
    this.blkIdom = 0 as i32*;
    this.blkLoopDepth = 0 as i32*;
    this.blkLoopHeader = 0 as i32*;
    this.blkFlags = 0 as u8*;
    this.blkFlagsCap = 0;

    this.instCap = 0;
    this.instCount = 0;
    this.instOp = 0 as u16*;
    this.instFlags = 0 as u16*;
    this.instTy = 0 as i32*;
    this.instDstVal = 0 as i32*;
    this.instArgStart = 0 as i32*;
    this.instArgCount = 0 as u16*;
    this.instExtra = 0 as i32*;
    this.instLocId = 0 as i32*;
    this.instImm64 = 0 as i64*;
    this.instBlockId = 0 as i32*;
    this.instPrev = 0 as i32*;
    this.instNext = 0 as i32*;

    this.argCap = 0;
    this.argCount = 0;
    this.argPool = 0 as i32*;

    this.switchCap = 0;
    this.switchCount = 0;
    this.switchVals = 0 as i64*;
    this.switchTargets = 0 as i32*;

    this.valCap = 0;
    this.valCount = 0;
    this.valTy = 0 as i32*;
    this.valDefInst = 0 as i32*;
    this.valDefBlock = 0 as i32*;
    this.valIsParam = 0 as u8*;
    this.valAliasRegion = 0 as i32*;
    this.valAddrSpace = 0 as u8*;
    this.valUniformity = 0 as u8*;
    this.valSecLabel = 0 as u8*;
    this.valFlags = 0 as i32*;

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
    this.usePool1 = false;
    this.hasInstLocs = 0;
    this.instLocCap = 0;
    this.hasValMeta = 0;
    this.valMetaCap = 0;
  }

  nameView(): String {
    return String.new(this.namePtr, this.nameLen as isize);
  }

  @inline
  getInstLocId(idx: i32): i32 {
    unsafe { return this.instLocId[idx] if (this.hasInstLocs != 0 && idx >= 0 && idx < this.instLocCap) else 0; }
  }

  setInstLocId(idx: i32, locId: i32): void {
    if (locId == 0 && this.hasInstLocs == 0) return;
    if (this.hasInstLocs == 0 || idx >= this.instLocCap) this.ensureInstLocs(idx + 1);
    unsafe { this.instLocId[idx] = locId; }
  }

  ensureInstLocs(need: i32): void {
    let minNeed = this.instCap if this.instCap >= need else need;
    if (this.hasInstLocs != 0 && this.instLocCap >= minNeed) return;
    if (this.hasInstLocs == 0 && this.instLocCap >= minNeed) {
      unsafe { for (let i = 0; i < this.instLocCap; i += 1) this.instLocId[i] = 0; }
      this.hasInstLocs = 1;
      return;
    }
    let copyCnt = this.instLocCap if this.hasInstLocs != 0 else 0;
    let nc = minNeed;
    this.instLocId = growI32Pool(this.instLocId, copyCnt, nc, this.usePool1);
    this.instLocCap = nc;
    this.hasInstLocs = 1;
  }

  @inline
  getValAliasRegion(v: i32): i32 {
    unsafe { return this.valAliasRegion[v] if (this.hasValMeta != 0 && v >= 0 && v < this.valMetaCap) else 0; }
  }

  @inline
  getValAddrSpace(v: i32): u8 {
    unsafe { return this.valAddrSpace[v] if (this.hasValMeta != 0 && v >= 0 && v < this.valMetaCap) else 0u8; }
  }

  @inline
  getValUniformity(v: i32): u8 {
    unsafe { return this.valUniformity[v] if (this.hasValMeta != 0 && v >= 0 && v < this.valMetaCap) else 0u8; }
  }

  @inline
  getValSecLabel(v: i32): u8 {
    unsafe { return this.valSecLabel[v] if (this.hasValMeta != 0 && v >= 0 && v < this.valMetaCap) else 0u8; }
  }

  @inline
  getValFlags(v: i32): i32 {
    unsafe { return this.valFlags[v] if (this.hasValMeta != 0 && v >= 0 && v < this.valMetaCap) else 0; }
  }

  ensureValMeta(): void {
    let minNeed = this.valCap if this.valCap >= 8 else 8;
    if (this.hasValMeta != 0 && this.valMetaCap >= minNeed) return;
    if (this.hasValMeta == 0 && this.valMetaCap >= minNeed) {
      for (let i = 0; i < this.valMetaCap; i += 1) {
        unsafe { this.valAliasRegion[i] = 0;
        this.valAddrSpace[i] = 0u8;
        this.valUniformity[i] = 0u8;
        this.valSecLabel[i] = 0u8;
        this.valFlags[i] = 0; }
      }
      this.hasValMeta = 1;
      return;
    }
    let oldCap = this.valMetaCap if this.hasValMeta != 0 else 0;
    let nc = minNeed;
    this.valAliasRegion = growI32Pool(this.valAliasRegion, oldCap, nc, this.usePool1);
    this.valAddrSpace = growU8Pool(this.valAddrSpace, oldCap, nc, this.usePool1);
    this.valUniformity = growU8Pool(this.valUniformity, oldCap, nc, this.usePool1);
    this.valSecLabel = growU8Pool(this.valSecLabel, oldCap, nc, this.usePool1);
    this.valFlags = growI32Pool(this.valFlags, oldCap, nc, this.usePool1);
    this.valMetaCap = nc;
    this.hasValMeta = 1;
  }

  setValSecLabel(v: i32, s: u8): void {
    if (s == 0u8 && this.hasValMeta == 0) return;
    if (this.hasValMeta == 0 || v >= this.valMetaCap) this.ensureValMeta();
    unsafe { this.valSecLabel[v] = s; }
  }

  setValUniformity(v: i32, u: u8): void {
    if (u == 0u8 && this.hasValMeta == 0) return;
    if (this.hasValMeta == 0 || v >= this.valMetaCap) this.ensureValMeta();
    unsafe { this.valUniformity[v] = u; }
  }

  orValFlags(v: i32, mask: i32): void {
    if (mask == 0) return;
    if (this.hasValMeta == 0 || v >= this.valMetaCap) this.ensureValMeta();
    unsafe { this.valFlags[v] = this.valFlags[v] | mask; }
  }

  setValMetaAll(v: i32, ar: i32, asp: u8, unif: u8, sec: u8, flags: i32): void {
    if (ar == 0 && asp == 0u8 && unif == 0u8 && sec == 0u8 && flags == 0 && this.hasValMeta == 0) return;
    if (this.hasValMeta == 0 || v >= this.valMetaCap) this.ensureValMeta();
    unsafe { this.valAliasRegion[v] = ar;
    this.valAddrSpace[v] = asp;
    this.valUniformity[v] = unif;
    this.valSecLabel[v] = sec;
    this.valFlags[v] = flags; }
  }

  blkIsThreaded(bi: i32): bool {
    if (this.blkFlags == (0 as u8*) || bi < 0 || bi >= this.blkFlagsCap) return false;
    unsafe { return (this.blkFlags[bi] & 1u8) != 0u8; }
  }

  setBlkThreaded(bi: i32): void {
    if (bi < 0) return;
    if (bi >= this.blkFlagsCap) {
      let nc = this.blkCap if this.blkCap > bi + 1 else bi + 8;
      this.blkFlags = growU8Pool(this.blkFlags, this.blkFlagsCap, nc, this.usePool1);
      for (let i = this.blkFlagsCap; i < nc; i += 1) unsafe { this.blkFlags[i] = 0u8; }
      this.blkFlagsCap = nc;
    }
    unsafe { this.blkFlags[bi] = this.blkFlags[bi] | 1u8; }
  }

  ensureRegCap(need: i32): void {
    if (need <= this.regCap) return;
    let nc = mirNextCap(this.regCap, need, 4);
    let p1 = this.usePool1;
    this.regKind = growI32Pool(this.regKind, this.regCount, nc, p1);
    this.regParent = growI32Pool(this.regParent, this.regCount, nc, p1);
    this.regFirstBlock = growI32Pool(this.regFirstBlock, this.regCount, nc, p1);
    this.regBlockCount = growI32Pool(this.regBlockCount, this.regCount, nc, p1);
    this.regMetaIdx = growI32Pool(this.regMetaIdx, this.regCount, nc, p1);
    this.regEffectMask = growI32Pool(this.regEffectMask, this.regCount, nc, p1);
    this.regUniformity = growI32Pool(this.regUniformity, this.regCount, nc, p1);
    this.regDialectId = growI32Pool(this.regDialectId, this.regCount, nc, p1);
    this.regCap = nc;
  }

  ensureBlkCap(need: i32): void {
    if (need <= this.blkCap) return;
    let nc = mirNextCap(this.blkCap, need, 8);
    let p1 = this.usePool1;
    this.blkRegionId = growI32Pool(this.blkRegionId, this.blkCount, nc, p1);
    this.blkFirstInst = growI32Pool(this.blkFirstInst, this.blkCount, nc, p1);
    this.blkLastInst = growI32Pool(this.blkLastInst, this.blkCount, nc, p1);
    this.blkInstCount = growI32Pool(this.blkInstCount, this.blkCount, nc, p1);
    this.blkParamStart = growI32Pool(this.blkParamStart, this.blkCount, nc, p1);
    this.blkParamCount = growI32Pool(this.blkParamCount, this.blkCount, nc, p1);
    this.blkTermOp = growI32Pool(this.blkTermOp, this.blkCount, nc, p1);
    this.blkCondVal = growI32Pool(this.blkCondVal, this.blkCount, nc, p1);
    this.blkRetVal = growI32Pool(this.blkRetVal, this.blkCount, nc, p1);
    this.blkSucc0 = growI32Pool(this.blkSucc0, this.blkCount, nc, p1);
    this.blkSucc1 = growI32Pool(this.blkSucc1, this.blkCount, nc, p1);
    this.blkArg0Start = growI32Pool(this.blkArg0Start, this.blkCount, nc, p1);
    this.blkArg0Count = growI32Pool(this.blkArg0Count, this.blkCount, nc, p1);
    this.blkArg1Start = growI32Pool(this.blkArg1Start, this.blkCount, nc, p1);
    this.blkArg1Count = growI32Pool(this.blkArg1Count, this.blkCount, nc, p1);
    this.blkSwitchStart = growI32Pool(this.blkSwitchStart, this.blkCount, nc, p1);
    this.blkSwitchCount = growI32Pool(this.blkSwitchCount, this.blkCount, nc, p1);
    this.blkCap = nc;
  }

  ensureInstCap(need: i32): void {
    if (need > this.instCap) {
      let nc = mirNextCap(this.instCap, need, 16);
      let p1 = this.usePool1;
      this.instOp = growU16Pool(this.instOp, this.instCount, nc, p1);
      this.instFlags = growU16Pool(this.instFlags, this.instCount, nc, p1);
      this.instTy = growI32Pool(this.instTy, this.instCount, nc, p1);
      this.instDstVal = growI32Pool(this.instDstVal, this.instCount, nc, p1);
      this.instArgStart = growI32Pool(this.instArgStart, this.instCount, nc, p1);
      this.instArgCount = growU16Pool(this.instArgCount, this.instCount, nc, p1);
      this.instExtra = growI32Pool(this.instExtra, this.instCount, nc, p1);
      this.instImm64 = growI64Pool(this.instImm64, this.instCount, nc, p1);
      this.instBlockId = growI32Pool(this.instBlockId, this.instCount, nc, p1);
      this.instPrev = growI32Pool(this.instPrev, this.instCount, nc, p1);
      this.instNext = growI32Pool(this.instNext, this.instCount, nc, p1);
      this.instCap = nc;
    }
    if (this.hasInstLocs != 0 && need > this.instLocCap) {
      let nc = mirNextCap(this.instLocCap, need, this.instCap);
      this.instLocId = growI32Pool(this.instLocId, this.instLocCap, nc, this.usePool1);
      this.instLocCap = nc;
    }
  }

  ensureInstCapExact(need: i32): void {
    if (need <= 0) return;
    let p1 = this.usePool1;
    if (need > this.instCap) {
      this.instOp = growU16Pool(this.instOp, this.instCount, need, p1);
      this.instFlags = growU16Pool(this.instFlags, this.instCount, need, p1);
      this.instTy = growI32Pool(this.instTy, this.instCount, need, p1);
      this.instDstVal = growI32Pool(this.instDstVal, this.instCount, need, p1);
      this.instArgStart = growI32Pool(this.instArgStart, this.instCount, need, p1);
      this.instArgCount = growU16Pool(this.instArgCount, this.instCount, need, p1);
      this.instExtra = growI32Pool(this.instExtra, this.instCount, need, p1);
      this.instImm64 = growI64Pool(this.instImm64, this.instCount, need, p1);
      this.instBlockId = growI32Pool(this.instBlockId, this.instCount, need, p1);
      this.instPrev = growI32Pool(this.instPrev, this.instCount, need, p1);
      this.instNext = growI32Pool(this.instNext, this.instCount, need, p1);
      this.instCap = need;
    }
    if (this.hasInstLocs != 0 && need > this.instLocCap) {
      this.instLocId = growI32Pool(this.instLocId, this.instLocCap, need, p1);
      this.instLocCap = need;
    }
  }

  ensureArgCap(need: i32): void {
    if (need <= this.argCap) return;
    let nc = mirNextCap(this.argCap, need, 32);
    this.argPool = growI32Pool(this.argPool, this.argCount, nc, this.usePool1);
    this.argCap = nc;
  }

  ensureArgCapExact(need: i32): void {
    if (need <= this.argCap || need <= 0) return;
    this.argPool = growI32Pool(this.argPool, this.argCount, need, this.usePool1);
    this.argCap = need;
  }

  ensureSwitchCap(need: i32): void {
    if (need <= this.switchCap) return;
    let nc = mirNextCap(this.switchCap, need, 4);
    let p1 = this.usePool1;
    this.switchVals = growI64Pool(this.switchVals, this.switchCount, nc, p1);
    this.switchTargets = growI32Pool(this.switchTargets, this.switchCount, nc, p1);
    this.switchCap = nc;
  }

  ensureValCapExact(need: i32): void {
    if (need <= 0) return;
    let p1 = this.usePool1;
    if (need > this.valCap) {
      this.valTy = growI32Pool(this.valTy, this.valCount, need, p1);
      this.valDefInst = growI32Pool(this.valDefInst, this.valCount, need, p1);
      this.valDefBlock = growI32Pool(this.valDefBlock, this.valCount, need, p1);
      this.valIsParam = growU8Pool(this.valIsParam, this.valCount, need, p1);
      this.valCap = need;
    }
    if (this.hasValMeta != 0 && need > this.valMetaCap) {
      this.valAliasRegion = growI32Pool(this.valAliasRegion, this.valMetaCap, need, p1);
      this.valAddrSpace = growU8Pool(this.valAddrSpace, this.valMetaCap, need, p1);
      this.valUniformity = growU8Pool(this.valUniformity, this.valMetaCap, need, p1);
      this.valSecLabel = growU8Pool(this.valSecLabel, this.valMetaCap, need, p1);
      this.valFlags = growI32Pool(this.valFlags, this.valMetaCap, need, p1);
      this.valMetaCap = need;
    }
    if (this.hasVerifyMeta != 0 && need > this.vmCap) {
      let oldCap = this.vmCap;
      this.vmUnitDimId = growI32(this.vmUnitDimId, oldCap, need);
      this.vmIntervalId = growI32(this.vmIntervalId, oldCap, need);
      this.vmZonoId = growI32(this.vmZonoId, oldCap, need);
      this.vmDistId = growI32(this.vmDistId, oldCap, need);
      this.vmCertId = growI32(this.vmCertId, oldCap, need);
      this.vmGhostPredId = growI32(this.vmGhostPredId, oldCap, need);
      for (let i = oldCap; i < need; i += 1) {
        unsafe { this.vmUnitDimId[i] = 0;
        this.vmIntervalId[i] = 0;
        this.vmZonoId[i] = 0;
        this.vmDistId[i] = 0;
        this.vmCertId[i] = 0;
        this.vmGhostPredId[i] = 0; }
      }
      this.vmCap = need;
    }
    if (this.hasUncertMeta != 0 && need > this.umCap) {
      let oldCap = this.umCap;
      this.umLoBits = growI64(this.umLoBits, oldCap, need);
      this.umHiBits = growI64(this.umHiBits, oldCap, need);
      this.umDistKind = growU8(this.umDistKind, oldCap, need);
      for (let i = oldCap; i < need; i += 1) {
        unsafe { this.umLoBits[i] = 0 as i64;
        this.umHiBits[i] = 0 as i64;
        this.umDistKind[i] = 0u8; }
      }
      this.umCap = need;
    }
  }

  ensureValCap(need: i32): void {
    let p1 = this.usePool1;
    if (need > this.valCap) {
      let nc = mirNextCap(this.valCap, need, 8);
      this.valTy = growI32Pool(this.valTy, this.valCount, nc, p1);
      this.valDefInst = growI32Pool(this.valDefInst, this.valCount, nc, p1);
      this.valDefBlock = growI32Pool(this.valDefBlock, this.valCount, nc, p1);
      this.valIsParam = growU8Pool(this.valIsParam, this.valCount, nc, p1);
      this.valCap = nc;
    }
    if (this.hasValMeta != 0 && need > this.valMetaCap) {
      let oldCap = this.valMetaCap;
      let nc = mirNextCap(oldCap, need, this.valCap);
      this.valAliasRegion = growI32Pool(this.valAliasRegion, oldCap, nc, p1);
      this.valAddrSpace = growU8Pool(this.valAddrSpace, oldCap, nc, p1);
      this.valUniformity = growU8Pool(this.valUniformity, oldCap, nc, p1);
      this.valSecLabel = growU8Pool(this.valSecLabel, oldCap, nc, p1);
      this.valFlags = growI32Pool(this.valFlags, oldCap, nc, p1);
      this.valMetaCap = nc;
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
        unsafe { this.vmUnitDimId[i] = 0;
        this.vmIntervalId[i] = 0;
        this.vmZonoId[i] = 0;
        this.vmDistId[i] = 0;
        this.vmCertId[i] = 0;
        this.vmGhostPredId[i] = 0; }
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
        unsafe { this.umLoBits[i] = 0 as i64;
        this.umHiBits[i] = 0 as i64;
        this.umDistKind[i] = 0u8; }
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
      unsafe { this.vmUnitDimId[i] = 0;
      this.vmIntervalId[i] = 0;
      this.vmZonoId[i] = 0;
      this.vmDistId[i] = 0;
      this.vmCertId[i] = 0;
      this.vmGhostPredId[i] = 0; }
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
      unsafe { this.umLoBits[i] = 0 as i64;
      this.umHiBits[i] = 0 as i64;
      this.umDistKind[i] = 0u8; }
    }
    this.umCap = nc;
    this.hasUncertMeta = 1;
  }

  pushArg(v: i32): i32 {
    let idx = this.argCount;
    this.ensureArgCap(idx + 1);
    unsafe { this.argPool[idx] = v; }
    this.argCount = idx + 1;
    return idx;
  }

  pushSwitchCase(val: i64, targetBlk: i32): i32 {
    let idx = this.switchCount;
    this.ensureSwitchCap(idx + 1);
    unsafe { this.switchVals[idx] = val;
    this.switchTargets[idx] = targetBlk; }
    this.switchCount = idx + 1;
    return idx;
  }

  // Resets counts to 0 (keeping grown capacities) and copies header + entry parameters from `src`.
  resetForReuse(src: MirFunc): void {
    this.id = src.id;
    this.namePtr = src.namePtr;
    this.nameLen = src.nameLen;
    this.sigTy = src.sigTy;
    this.retTy = src.retTy;
    this.linkage = src.linkage;
    this.cc = src.cc;
    this.effectMask = src.effectMask;
    this.wgSizeX = src.wgSizeX;
    this.wgSizeY = src.wgSizeY;
    this.wgSizeZ = src.wgSizeZ;
    this.rootRegion = -1;
    this.canonicalSha256 = "";
    this.regCount = 0;
    this.blkCount = 0;
    if (this.blkFlags != (0 as u8*) && this.blkFlagsCap > 0) {
      for (let zi = 0; zi < this.blkFlagsCap; zi += 1) unsafe { this.blkFlags[zi] = 0u8; }
    }
    this.instCount = 0;
    this.argCount = 0;
    this.switchCount = 0;
    this.valCount = 0;
    this.paramValStart = src.paramValStart;
    this.paramCount = src.paramCount;
    this.hasVerifyMeta = 0;
    this.hasUncertMeta = 0;
    this.hasInstLocs = 0;
    this.hasValMeta = 0;
    this.rpoCount = 0;
    this.predCount = 0;
    this.cfgDirty = 1;
    let vc = src.valCount;
    if (vc > 0) {
      this.ensureValCap(vc);
      copyBytes(this.valTy as usize, src.valTy as usize, (vc as usize) * 4);
      copyBytes(this.valDefInst as usize, src.valDefInst as usize, (vc as usize) * 4);
      copyBytes(this.valDefBlock as usize, src.valDefBlock as usize, (vc as usize) * 4);
      copyBytes(this.valIsParam as usize, src.valIsParam as usize, vc as usize);
      if (src.hasValMeta != 0) {
        this.ensureValMeta();
        let copyCnt = vc if vc <= src.valMetaCap else src.valMetaCap;
        copyBytes(this.valAliasRegion as usize, src.valAliasRegion as usize, (copyCnt as usize) * 4);
        copyBytes(this.valAddrSpace as usize, src.valAddrSpace as usize, copyCnt as usize);
        copyBytes(this.valUniformity as usize, src.valUniformity as usize, copyCnt as usize);
        copyBytes(this.valSecLabel as usize, src.valSecLabel as usize, copyCnt as usize);
        copyBytes(this.valFlags as usize, src.valFlags as usize, (copyCnt as usize) * 4);
        for (let zi = copyCnt; zi < this.valMetaCap; zi += 1) {
          unsafe { this.valAliasRegion[zi] = 0;
          this.valAddrSpace[zi] = 0u8;
          this.valUniformity[zi] = 0u8;
          this.valSecLabel[zi] = 0u8;
          this.valFlags[zi] = 0; }
        }
      }
      this.valCount = vc;
    }
  }

  resetPool1Backing(): void {
    this.usePool1 = false;
    this.regCap = 0; this.regCount = 0;
    this.blkCap = 0; this.blkCount = 0;
    this.blkFlags = 0 as u8*; this.blkFlagsCap = 0;
    this.instCap = 0; this.instCount = 0;
    this.instLocCap = 0; this.hasInstLocs = 0;
    this.argCap = 0; this.argCount = 0;
    this.switchCap = 0; this.switchCount = 0;
    this.valCap = 0; this.valCount = 0;
    this.valMetaCap = 0; this.hasValMeta = 0;
    this.vmCap = 0; this.hasVerifyMeta = 0;
    this.umCap = 0; this.hasUncertMeta = 0;
  }

  // Copies lowered tables from staging `src` into compact, right-sized arrays on `this`.
  copyCompactFrom(src: MirFunc): void {
    this.rootRegion = src.rootRegion;
    this.paramValStart = src.paramValStart;
    this.paramCount = src.paramCount;
    this.canonicalSha256 = "";
    this.rpoCount = 0;
    this.predCount = 0;
    this.cfgDirty = 1;

    let rc = src.regCount;
    this.regCount = rc;
    this.regCap = rc;
    if (rc > 0) {
      this.regKind = growI32(src.regKind, rc, rc);
      this.regParent = growI32(src.regParent, rc, rc);
      this.regFirstBlock = growI32(src.regFirstBlock, rc, rc);
      this.regBlockCount = growI32(src.regBlockCount, rc, rc);
      this.regMetaIdx = growI32(src.regMetaIdx, rc, rc);
      this.regEffectMask = growI32(src.regEffectMask, rc, rc);
      this.regUniformity = growI32(src.regUniformity, rc, rc);
      this.regDialectId = growI32(src.regDialectId, rc, rc);
    }

    let bc = src.blkCount;
    this.blkCount = bc;
    this.blkCap = bc;
    if (bc > 0) {
      this.blkRegionId = growI32(src.blkRegionId, bc, bc);
      this.blkFirstInst = growI32(src.blkFirstInst, bc, bc);
      this.blkLastInst = growI32(src.blkLastInst, bc, bc);
      this.blkInstCount = growI32(src.blkInstCount, bc, bc);
      this.blkParamStart = growI32(src.blkParamStart, bc, bc);
      this.blkParamCount = growI32(src.blkParamCount, bc, bc);
      this.blkTermOp = growI32(src.blkTermOp, bc, bc);
      this.blkCondVal = growI32(src.blkCondVal, bc, bc);
      this.blkRetVal = growI32(src.blkRetVal, bc, bc);
      this.blkSucc0 = growI32(src.blkSucc0, bc, bc);
      this.blkSucc1 = growI32(src.blkSucc1, bc, bc);
      this.blkArg0Start = growI32(src.blkArg0Start, bc, bc);
      this.blkArg0Count = growI32(src.blkArg0Count, bc, bc);
      this.blkArg1Start = growI32(src.blkArg1Start, bc, bc);
      this.blkArg1Count = growI32(src.blkArg1Count, bc, bc);
      this.blkSwitchStart = growI32(src.blkSwitchStart, bc, bc);
      this.blkSwitchCount = growI32(src.blkSwitchCount, bc, bc);
      if (src.blkFlags != (0 as u8*) && src.blkFlagsCap > 0) {
        let copyCnt = bc if bc <= src.blkFlagsCap else src.blkFlagsCap;
        this.blkFlags = growU8(src.blkFlags, copyCnt, bc);
        for (let zi = copyCnt; zi < bc; zi += 1) unsafe { this.blkFlags[zi] = 0u8; }
        this.blkFlagsCap = bc;
      } else {
        this.blkFlags = 0 as u8*;
        this.blkFlagsCap = 0;
      }
    }

    let ic = src.instCount;
    this.instCount = ic;
    if (ic > 0) {
      let iCap = ic;
      this.instCap = iCap;
      this.instOp = growU16(src.instOp, ic, iCap);
      this.instFlags = growU16(src.instFlags, ic, iCap);
      this.instTy = growI32(src.instTy, ic, iCap);
      this.instDstVal = growI32(src.instDstVal, ic, iCap);
      this.instArgStart = growI32(src.instArgStart, ic, iCap);
      this.instArgCount = growU16(src.instArgCount, ic, iCap);
      this.instExtra = growI32(src.instExtra, ic, iCap);
      this.instImm64 = growI64(src.instImm64, ic, iCap);
      this.instBlockId = growI32(src.instBlockId, ic, iCap);
      this.instPrev = growI32(src.instPrev, ic, iCap);
      this.instNext = growI32(src.instNext, ic, iCap);
      if (src.hasInstLocs != 0) {
        let copyCnt = ic if ic <= src.instLocCap else src.instLocCap;
        this.instLocId = growI32(src.instLocId, copyCnt, iCap);
        this.instLocCap = iCap;
        this.hasInstLocs = 1;
      } else {
        this.instLocId = 0 as i32*;
        this.instLocCap = 0;
        this.hasInstLocs = 0;
      }
    } else {
      this.instCap = 0;
      this.instLocId = 0 as i32*;
      this.instLocCap = 0;
      this.hasInstLocs = 0;
    }

    let ac = src.argCount;
    this.argCount = ac;
    if (ac > 0) {
      let aCap = ac;
      this.argCap = aCap;
      this.argPool = growI32(src.argPool, ac, aCap);
    } else {
      this.argCap = 0;
    }

    let sc = src.switchCount;
    this.switchCount = sc;
    this.switchCap = sc;
    if (sc > 0) {
      this.switchVals = growI64(src.switchVals, sc, sc);
      this.switchTargets = growI32(src.switchTargets, sc, sc);
    }

    let vc = src.valCount;
    this.valCount = vc;
    if (vc > 0) {
      let vCap = vc;
      this.valCap = vCap;
      this.valTy = growI32(src.valTy, vc, vCap);
      this.valDefInst = growI32(src.valDefInst, vc, vCap);
      this.valDefBlock = growI32(src.valDefBlock, vc, vCap);
      this.valIsParam = growU8(src.valIsParam, vc, vCap);
      if (src.hasValMeta != 0) {
        let copyCnt = vc if vc <= src.valMetaCap else src.valMetaCap;
        this.valAliasRegion = growI32(src.valAliasRegion, copyCnt, vCap);
        this.valAddrSpace = growU8(src.valAddrSpace, copyCnt, vCap);
        this.valUniformity = growU8(src.valUniformity, copyCnt, vCap);
        this.valSecLabel = growU8(src.valSecLabel, copyCnt, vCap);
        this.valFlags = growI32(src.valFlags, copyCnt, vCap);
        this.valMetaCap = vCap;
        this.hasValMeta = 1;
      } else {
        this.valAliasRegion = 0 as i32*;
        this.valAddrSpace = 0 as u8*;
        this.valUniformity = 0 as u8*;
        this.valSecLabel = 0 as u8*;
        this.valFlags = 0 as i32*;
        this.valMetaCap = 0;
        this.hasValMeta = 0;
      }
    } else {
      this.valCap = 0;
      this.valMetaCap = 0;
      this.hasValMeta = 0;
    }

    if (src.hasVerifyMeta != 0 && vc > 0) {
      let vCap = this.valCap;
      let copyCnt = vc if vc <= src.vmCap else src.vmCap;
      this.vmUnitDimId = growI32(src.vmUnitDimId, copyCnt, vCap);
      this.vmIntervalId = growI32(src.vmIntervalId, copyCnt, vCap);
      this.vmZonoId = growI32(src.vmZonoId, copyCnt, vCap);
      this.vmDistId = growI32(src.vmDistId, copyCnt, vCap);
      this.vmCertId = growI32(src.vmCertId, copyCnt, vCap);
      this.vmGhostPredId = growI32(src.vmGhostPredId, copyCnt, vCap);
      this.vmCap = vCap;
      this.hasVerifyMeta = 1;
    } else {
      this.hasVerifyMeta = 0;
      this.vmCap = 0;
    }

    if (src.hasUncertMeta != 0 && vc > 0) {
      let vCap = this.valCap;
      let copyCnt = vc if vc <= src.umCap else src.umCap;
      this.umLoBits = growI64(src.umLoBits, copyCnt, vCap);
      this.umHiBits = growI64(src.umHiBits, copyCnt, vCap);
      this.umDistKind = growU8(src.umDistKind, copyCnt, vCap);
      this.umCap = vCap;
      this.hasUncertMeta = 1;
    } else {
      this.hasUncertMeta = 0;
      this.umCap = 0;
    }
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
  simpleTyBuckets: i32*;
  simpleTyNext: i32*;
  simpleTyNextCap: i32;
  tyIndexedCount: i32;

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
  globalFlags: i32*;
  globalSectionPtr: usize*;
  globalSectionLen: i32*;
  globalLinkNamePtr: usize*;
  globalLinkNameLen: i32*;

  // Strings SoA
  strCount: i32;
  strCap: i32;
  strPtr: usize*;
  strLen: i32*;
  strOffset: i32*;
  dataLen: i32;

  // Inline Assembly descriptors SoA
  asmCount: i32;
  asmCap: i32;
  asmTplPtr: usize*;
  asmTplLen: i32*;
  asmOpStart: i32*;
  asmOpCount: i32*;
  asmOpTotal: i32;
  asmOpCap: i32;
  asmOpNamePtr: usize*;
  asmOpNameLen: i32*;
  asmOpKind: u8*;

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
    unsafe { this.tyKind = alloc(64 * 4) as i32*;
    this.tyBits = alloc(64 * 4) as i32*;
    this.tyElem = alloc(64 * 4) as i32*;
    this.tyLenOrRank = alloc(64 * 4) as i32*;
    this.tyAddrSpace = alloc(64 * 4) as i32*;
    this.tyExtraStart = alloc(64 * 4) as i32*;
    this.tyExtraCount = alloc(64 * 4) as i32*; }
    this.tyExtraCap = 64;
    this.tyExtraUsed = 0;
    unsafe { this.tyExtra = alloc(64 * 4) as i32*; }
    this.simpleTyNextCap = 64;
    this.tyIndexedCount = 0;
    unsafe {
      this.simpleTyBuckets = alloc(2048 * 4) as i32*;
      this.simpleTyNext = alloc(64 * 4) as i32*;
      for (let b = 0; b < 2048; b += 1) this.simpleTyBuckets[b] = -1;
      for (let n0 = 0; n0 < 64; n0 += 1) this.simpleTyNext[n0] = -1;
    }

    this.structCap = 32;
    this.structCount = 0;
    unsafe { this.structNamePtr = alloc(32 * sizeof(usize)) as usize*;
    this.structNameLen = alloc(32 * 4) as i32*;
    this.structSize = alloc(32 * 4) as i32*;
    this.structAlign = alloc(32 * 4) as i32*;
    this.structRepr = alloc(32 * 4) as i32*;
    this.structIsValue = alloc(32) as u8*;
    this.structIsManaged = alloc(32) as u8*; }
    for (let si0 = 0; si0 < 32; si0 += 1) {
      unsafe { this.structIsValue[si0] = 0u8;
      this.structIsManaged[si0] = 0u8; }
    }
    unsafe { this.structFieldStart = alloc(32 * 4) as i32*;
    this.structFieldCount = alloc(32 * 4) as i32*; }

    this.fieldCap = 64;
    this.fieldCount = 0;
    unsafe { this.fieldNamePtr = alloc(64 * sizeof(usize)) as usize*;
    this.fieldNameLen = alloc(64 * 4) as i32*;
    this.fieldTy = alloc(64 * 4) as i32*;
    this.fieldOffset = alloc(64 * 4) as i32*;
    this.fieldSize = alloc(64 * 4) as i32*; }

    this.globalCap = 32;
    this.globalCount = 0;
    unsafe { this.globalNamePtr = alloc(32 * sizeof(usize)) as usize*;
    this.globalNameLen = alloc(32 * 4) as i32*;
    this.globalTy = alloc(32 * 4) as i32*;
    this.globalInitKind = alloc(32) as u8*;
    this.globalInitBits = alloc(32 * 8) as i64*;
    this.globalAddrSpace = alloc(32) as u8*;
    this.globalLinkage = alloc(32) as u8*;
    this.globalIsConst = alloc(32) as u8*;
    this.globalFlags = alloc(32 * 4) as i32*;
    this.globalSectionPtr = alloc(32 * sizeof(usize)) as usize*;
    this.globalSectionLen = alloc(32 * 4) as i32*;
    this.globalLinkNamePtr = alloc(32 * sizeof(usize)) as usize*;
    this.globalLinkNameLen = alloc(32 * 4) as i32*; }

    this.strCap = 32;
    this.strCount = 0;
    unsafe { this.strPtr = alloc(32 * sizeof(usize)) as usize*;
    this.strLen = alloc(32 * 4) as i32*;
    this.strOffset = alloc(32 * 4) as i32*; }
    this.dataLen = 0;

    this.asmCount = 0;
    this.asmCap = 0;
    this.asmTplPtr = 0 as usize*;
    this.asmTplLen = 0 as i32*;
    this.asmOpStart = 0 as i32*;
    this.asmOpCount = 0 as i32*;
    this.asmOpTotal = 0;
    this.asmOpCap = 0;
    this.asmOpNamePtr = 0 as usize*;
    this.asmOpNameLen = 0 as i32*;
    this.asmOpKind = 0 as u8*;

    this.certCap = 16;
    this.certCount = 0;
    unsafe { this.certKind = alloc(16) as u8*;
    this.certValid = alloc(16) as u8*;
    this.certLocId = alloc(16 * 4) as i32*; }

    this.locCap = 64;
    this.locCount = 0;
    unsafe { this.locFileId = alloc(64 * 4) as i32*;
    this.locLine = alloc(64 * 4) as i32*;
    this.locCol = alloc(64 * 4) as i32*;
    this.locInlinedFrom = alloc(64 * 4) as i32*; }

    this.fnCap = 32;
    this.fnCount = 0;
    unsafe { this.fnPtrs = alloc(32 * sizeof(usize)) as usize*; }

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
    unsafe { this.tyKind[id] = kind;
    this.tyBits[id] = bits;
    this.tyElem[id] = elem;
    this.tyLenOrRank[id] = lenOrRank;
    this.tyAddrSpace[id] = addrSpace;
    this.tyExtraStart[id] = extraStart;
    this.tyExtraCount[id] = extraCount; }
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
    let ptrBits = 64 if isFlat64() else 32;
    this.pushRawType(MIR_TY_INT, ptrBits, 0, 0, 1, 0, 0);          // 10 USIZE (distinct marker addrSpace=1)
    this.pushRawType(MIR_TY_F32, 32, 0, 0, 0, 0, 0);          // 11 F32
    this.pushRawType(MIR_TY_F64, 64, 0, 0, 0, 0, 0);          // 12 F64
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_U8, 16, 0, 0, 0);// 13 V128
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_F32, 4, 0, 0, 0);// 14 F32X4
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_F64, 2, 0, 0, 0);// 15 F64X2
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_I32, 4, 0, 0, 0);// 16 I32X4
    this.pushRawType(MIR_TY_PTR, ptrBits, TY_MIR_U8, 0, AS_GENERIC, 0, 0); // 17 PTR_U8
    this.pushRawType(MIR_TY_RNG_KEY, 128, 0, 0, 0, 0, 0);     // 18 RNG_KEY
    this.pushRawType(MIR_TY_DYN, 64, 0, 0, 0, 0, 0);          // 19 DYN
    this.pushRawType(MIR_TY_VEC, 256, TY_MIR_F32, 8, 0, 0, 0);// 20 F32X8
    this.pushRawType(MIR_TY_VEC, 256, TY_MIR_F64, 4, 0, 0, 0);// 21 F64X4
    this.pushRawType(MIR_TY_VEC, 256, TY_MIR_I32, 8, 0, 0, 0);// 22 I32X8
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_I8, 16, 0, 0, 0);// 23 I8X16
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_I16, 8, 0, 0, 0);// 24 I16X8
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_I64, 2, 0, 0, 0);// 25 I64X2
    this.pushRawType(MIR_TY_VEC, 128, TY_MIR_U32, 4, 0, 0, 0);// 26 U32X4
    this.pushRawType(MIR_TY_VEC, 256, TY_MIR_I64, 4, 0, 0, 0);// 27 I64X4
  }

  pushTypeExtra(val: i32): i32 {
    let idx = this.tyExtraUsed;
    if (idx + 1 > this.tyExtraCap) {
      let nc = mirNextCap(this.tyExtraCap, idx + 1, 64);
      this.tyExtra = growI32(this.tyExtra, this.tyExtraUsed, nc);
      this.tyExtraCap = nc;
    }
    unsafe { this.tyExtra[idx] = val; }
    this.tyExtraUsed = idx + 1;
    return idx;
  }

  typeEquals(a: i32, b: i32): bool {
    if (a == b) return true;
    if (a < 0 || b < 0 || a >= this.tyCount || b >= this.tyCount) return false;
    unsafe { if (this.tyKind[a] != this.tyKind[b]) return false;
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
    } }
    return true;
  }

  private hashSimpleType(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32): i32 {
    let h: u32 = ((kind as u32) * (2654435761 as u32)) ^ ((bits as u32) * (2246822519 as u32));
    h = (h ^ ((elem as u32) * (3266489917 as u32))) + ((lenOrRank as u32) * (668265263 as u32));
    h = (h ^ ((addrSpace as u32) * (374761393 as u32))) ^ ((extraStart as u32) * (2654435761 as u32));
    h = h ^ (h >> (13 as u32));
    return (h as i32) & 2047;
  }

  private syncSimpleTypeHash(): void {
    let tc = this.tyCount;
    if (this.tyIndexedCount >= tc) return;
    if (tc > this.simpleTyNextCap) {
      let nc = mirNextCap(this.simpleTyNextCap, tc, 64);
      this.simpleTyNext = growI32(this.simpleTyNext, this.simpleTyNextCap, nc);
      unsafe {
        for (let k = this.simpleTyNextCap; k < nc; k += 1) this.simpleTyNext[k] = -1;
      }
      this.simpleTyNextCap = nc;
    }
    unsafe {
      while (this.tyIndexedCount < tc) {
        let i = this.tyIndexedCount;
        this.tyIndexedCount = i + 1;
        if (this.tyExtraCount[i] == 0) {
          let b = this.hashSimpleType(
            this.tyKind[i],
            this.tyBits[i],
            this.tyElem[i],
            this.tyLenOrRank[i],
            this.tyAddrSpace[i],
            this.tyExtraStart[i]
          );
          this.simpleTyNext[i] = this.simpleTyBuckets[b];
          this.simpleTyBuckets[b] = i;
        } else {
          this.simpleTyNext[i] = -1;
        }
      }
    }
  }

  private findSimpleType(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32): i32 {
    this.syncSimpleTypeHash();
    let b = this.hashSimpleType(kind, bits, elem, lenOrRank, addrSpace, extraStart);
    unsafe {
      let i = this.simpleTyBuckets[b];
      while (i >= 0) {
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
        i = this.simpleTyNext[i];
      }
    }
    return -1;
  }

  private internExtraType(kind: i32, bits: i32, elem: i32, lenOrRank: i32, addrSpace: i32, extraStart: i32, extraCount: i32): i32 {
    for (let i = MIR_PRIM_TYPE_COUNT; i < this.tyCount; i += 1) {
      unsafe { if (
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
      } }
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
    unsafe { let eb = this.tyBits[elemTy] if elemTy >= 0 && elemTy < this.tyCount else 32;
    let totalBits = (eb * lanes) if lanes > 0 else 0;
    let hit = this.findSimpleType(MIR_TY_VEC, totalBits, elemTy, lanes, 0, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_VEC, totalBits, elemTy, lanes, 0, 0, 0); }
  }

  internPtrType(elemTy: i32, addrSpace: i32): i32 {
    let bits = 64 if isFlat64() else 32;
    let hit = this.findSimpleType(MIR_TY_PTR, bits, elemTy, 0, addrSpace, 0);
    if (hit >= 0) return hit;
    return this.pushRawType(MIR_TY_PTR, bits, elemTy, 0, addrSpace, 0, 0);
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
    unsafe { let k = this.tyKind[ty];
    return k == MIR_TY_INT || k == MIR_TY_BV; }
  }

  isFloatType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    unsafe { let k = this.tyKind[ty];
    return k == MIR_TY_F32 || k == MIR_TY_F64; }
  }

  isPtrType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    unsafe { return this.tyKind[ty] == MIR_TY_PTR; }
  }

  isIntLikeType(ty: i32): bool {
    if (ty < 0 || ty >= this.tyCount) return false;
    unsafe { let k = this.tyKind[ty];
    return k == MIR_TY_BOOL || k == MIR_TY_INT || k == MIR_TY_BV || k == MIR_TY_PTR; }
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
        unsafe { this.structIsValue[zi] = 0u8;
        this.structIsManaged[zi] = 0u8; }
      }
      this.structFieldStart = growI32(this.structFieldStart, this.structCount, nc);
      this.structFieldCount = growI32(this.structFieldCount, this.structCount, nc);
      this.structCap = nc;
    }
    unsafe { this.structNamePtr[id] = namePtr;
    this.structNameLen[id] = nameLen;
    this.structSize[id] = size;
    this.structAlign[id] = align;
    this.structRepr[id] = repr;
    this.structIsValue[id] = (1 if isValue != 0 else 0) as u8;
    this.structIsManaged[id] = 0u8;
    this.structFieldStart[id] = this.fieldCount;
    this.structFieldCount[id] = 0; }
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
    unsafe { if (this.structFieldCount[structId] == 0) {
      this.structFieldStart[structId] = fid;
    }
    this.fieldNamePtr[fid] = namePtr;
    this.fieldNameLen[fid] = nameLen;
    this.fieldTy[fid] = ty;
    this.fieldOffset[fid] = offset;
    this.fieldSize[fid] = size; }
    this.fieldCount = fid + 1;
    unsafe { this.structFieldCount[structId] += 1; }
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
      this.globalFlags = growI32(this.globalFlags, this.globalCount, nc);
      this.globalSectionPtr = growUsize(this.globalSectionPtr, this.globalCount, nc);
      this.globalSectionLen = growI32(this.globalSectionLen, this.globalCount, nc);
      this.globalLinkNamePtr = growUsize(this.globalLinkNamePtr, this.globalCount, nc);
      this.globalLinkNameLen = growI32(this.globalLinkNameLen, this.globalCount, nc);
      this.globalCap = nc;
    }
    unsafe { this.globalNamePtr[id] = namePtr;
    this.globalNameLen[id] = nameLen;
    this.globalTy[id] = ty;
    this.globalInitKind[id] = initKind as u8;
    this.globalInitBits[id] = initBits;
    this.globalAddrSpace[id] = addrSpace as u8;
    this.globalLinkage[id] = linkage as u8;
    this.globalIsConst[id] = (1 if isConst != 0 else 0) as u8;
    this.globalFlags[id] = 0;
    this.globalSectionPtr[id] = 0;
    this.globalSectionLen[id] = 0;
    this.globalLinkNamePtr[id] = 0;
    this.globalLinkNameLen[id] = 0; }
    this.globalCount = id + 1;
    return id;
  }

  addInlineAsm(tplPtr: usize, tplLen: i32): i32 {
    let id = this.asmCount;
    if (id + 1 > this.asmCap) {
      let nc = mirNextCap(this.asmCap, id + 1, 16);
      this.asmTplPtr = growUsize(this.asmTplPtr, this.asmCount, nc);
      this.asmTplLen = growI32(this.asmTplLen, this.asmCount, nc);
      this.asmOpStart = growI32(this.asmOpStart, this.asmCount, nc);
      this.asmOpCount = growI32(this.asmOpCount, this.asmCount, nc);
      this.asmCap = nc;
    }
    unsafe {
      this.asmTplPtr[id] = tplPtr;
      this.asmTplLen[id] = tplLen;
      this.asmOpStart[id] = this.asmOpTotal;
      this.asmOpCount[id] = 0;
    }
    this.asmCount = id + 1;
    return id;
  }

  addInlineAsmOp(asmId: i32, namePtr: usize, nameLen: i32, kind: i32): void {
    let oi = this.asmOpTotal;
    if (oi + 1 > this.asmOpCap) {
      let nc = mirNextCap(this.asmOpCap, oi + 1, 32);
      this.asmOpNamePtr = growUsize(this.asmOpNamePtr, this.asmOpTotal, nc);
      this.asmOpNameLen = growI32(this.asmOpNameLen, this.asmOpTotal, nc);
      this.asmOpKind = growU8(this.asmOpKind, this.asmOpTotal, nc);
      this.asmOpCap = nc;
    }
    unsafe {
      this.asmOpNamePtr[oi] = namePtr;
      this.asmOpNameLen[oi] = nameLen;
      this.asmOpKind[oi] = kind as u8;
      this.asmOpCount[asmId] += 1;
    }
    this.asmOpTotal = oi + 1;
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
    unsafe { this.strPtr[id] = ptr;
    this.strLen[id] = len;
    this.strOffset[id] = offset; }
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
    unsafe { this.certKind[idx] = kind as u8;
    this.certValid[idx] = (1 if valid != 0 else 0) as u8;
    this.certLocId[idx] = locId; }
    this.certCount = idx + 1;
    return idx + 1;
  }

  invalidateCert(certId: i32): void {
    if (certId > 0 && certId <= this.certCount) {
      unsafe { this.certValid[certId - 1] = 0u8; }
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
    unsafe { this.locFileId[id] = fileId;
    this.locLine[id] = line;
    this.locCol[id] = col;
    this.locInlinedFrom[id] = inlinedFrom; }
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
    unsafe { this.fnPtrs[id] = fn as usize; }
    this.fnCount = id + 1;
    return id;
  }

  getFunc(idx: i32): MirFunc {
    unsafe { return this.fnPtrs[idx] as MirFunc; }
  }
}
