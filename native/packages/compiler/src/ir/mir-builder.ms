// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured MIR builder + IEEE-754 bit conversion + canonical SHA-256 hashing.
import { alloc } from "@modelscript/std/mem/arena";
import { sha256Hex } from "@modelscript/std/crypto";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "./mir";
import {
  TERM_BR,
  TERM_JMP,
  TERM_NONE,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TERM_YIELD,
  TY_MIR_VOID,
} from "./mir-types";

let gBitBuf: usize = 0;

function ensureBitBuf(): usize {
  if (gBitBuf == 0) gBitBuf = alloc(8);
  return gBitBuf;
}

export function f64ToBits(v: f64): i64 {
  let buf = ensureBitBuf();
  unsafe { (buf as f64*)[0] = v;
  return (buf as i64*)[0]; }
}

export function bitsToF64(bits: i64): f64 {
  let buf = ensureBitBuf();
  unsafe { (buf as i64*)[0] = bits;
  return (buf as f64*)[0]; }
}

export class MirBuilder {
  mod: MirModule;
  fn: MirFunc;
  curRegion: i32;
  curBlock: i32;

  constructor(mod: MirModule, fn: MirFunc) {
    this.mod = mod;
    this.fn = fn;
    this.curRegion = fn.rootRegion;
    this.curBlock = -1;
  }

  resetFor(fn: MirFunc): void {
    this.fn = fn;
    this.curRegion = fn.rootRegion;
    this.curBlock = -1;
  }

  resetForMod(mod: MirModule, fn: MirFunc): void {
    this.mod = mod;
    this.fn = fn;
    this.curRegion = fn.rootRegion;
    this.curBlock = -1;
  }

  private allocVal(ty: i32, defBlock: i32, defInst: i32, isParam: i32): i32 {
    let fn = this.fn;
    let v = fn.valCount;
    fn.ensureValCap(v + 1);
    unsafe { fn.valTy[v] = ty;
    fn.valDefInst[v] = defInst;
    fn.valDefBlock[v] = defBlock;
    fn.valIsParam[v] = isParam as u8; }
    if (fn.hasValMeta != 0) {
      unsafe { fn.valAliasRegion[v] = 0;
      fn.valAddrSpace[v] = 0u8;
      fn.valUniformity[v] = 0u8;
      fn.valSecLabel[v] = 0u8;
      fn.valFlags[v] = 0; }
    }
    fn.valCount = v + 1;
    return v;
  }

  private allocValAt(v: i32, ty: i32, defBlock: i32, defInst: i32, isParam: i32): i32 {
    let fn = this.fn;
    if (v + 1 > fn.valCount) {
      let oldCnt = fn.valCount;
      fn.ensureValCap(v + 1);
      for (let i = oldCnt; i <= v; i += 1) {
        unsafe { fn.valTy[i] = 0;
        fn.valDefInst[i] = -1;
        fn.valDefBlock[i] = -1;
        fn.valIsParam[i] = 0u8; }
        if (fn.hasValMeta != 0) {
          unsafe { fn.valAliasRegion[i] = 0;
          fn.valAddrSpace[i] = 0u8;
          fn.valUniformity[i] = 0u8;
          fn.valSecLabel[i] = 0u8;
          fn.valFlags[i] = 0; }
        }
      }
      fn.valCount = v + 1;
    }
    unsafe { fn.valTy[v] = ty;
    fn.valDefInst[v] = defInst;
    fn.valDefBlock[v] = defBlock;
    fn.valIsParam[v] = isParam as u8; }
    return v;
  }

  addRegion(kind: i32, parent: i32, effectMask: i32, uniformity: i32, dialectId: i32): i32 {
    let fn = this.fn;
    let rid = fn.regCount;
    fn.ensureRegCap(rid + 1);
    unsafe { fn.regKind[rid] = kind;
    fn.regParent[rid] = parent;
    fn.regFirstBlock[rid] = -1;
    fn.regBlockCount[rid] = 0;
    fn.regMetaIdx[rid] = -1;
    fn.regEffectMask[rid] = effectMask;
    fn.regUniformity[rid] = uniformity;
    fn.regDialectId[rid] = dialectId; }
    fn.regCount = rid + 1;
    if (fn.rootRegion < 0 && parent < 0) fn.rootRegion = rid;
    this.curRegion = rid;
    fn.cfgDirty = 1;
    return rid;
  }

  addBlock(regionId: i32): i32 {
    let fn = this.fn;
    let bid = fn.blkCount;
    fn.ensureBlkCap(bid + 1);
    unsafe { fn.blkRegionId[bid] = regionId;
    fn.blkFirstInst[bid] = -1;
    fn.blkLastInst[bid] = -1;
    fn.blkInstCount[bid] = 0;
    fn.blkParamStart[bid] = fn.argCount;
    fn.blkParamCount[bid] = 0;
    fn.blkTermOp[bid] = TERM_NONE;
    fn.blkCondVal[bid] = -1;
    fn.blkRetVal[bid] = -1;
    fn.blkSucc0[bid] = -1;
    fn.blkSucc1[bid] = -1;
    fn.blkArg0Start[bid] = 0;
    fn.blkArg0Count[bid] = 0;
    fn.blkArg1Start[bid] = 0;
    fn.blkArg1Count[bid] = 0;
    fn.blkSwitchStart[bid] = 0;
    fn.blkSwitchCount[bid] = 0; }
    fn.blkCount = bid + 1;
    if (regionId >= 0 && regionId < fn.regCount) {
      unsafe { if (fn.regFirstBlock[regionId] < 0) {
        fn.regFirstBlock[regionId] = bid;
      }
      fn.regBlockCount[regionId] += 1; }
    }
    this.curBlock = bid;
    this.curRegion = regionId;
    fn.cfgDirty = 1;
    return bid;
  }

  positionAtBlock(blockId: i32): void {
    this.curBlock = blockId;
    if (blockId >= 0 && blockId < this.fn.blkCount) {
      unsafe { this.curRegion = this.fn.blkRegionId[blockId]; }
    }
  }

  blockIsTerminated(blockId: i32): bool {
    if (blockId < 0 || blockId >= this.fn.blkCount) return true;
    unsafe { return this.fn.blkTermOp[blockId] != TERM_NONE; }
  }

  addFuncParam(ty: i32): i32 {
    let fn = this.fn;
    let v = this.allocVal(ty, 0, -1, 1);
    if (fn.paramCount == 0) {
      fn.paramValStart = v;
    }
    fn.paramCount += 1;
    return v;
  }

  addBlockParam(blockId: i32, ty: i32): i32 {
    let fn = this.fn;
    let v = this.allocVal(ty, blockId, -1, 1);
    unsafe { if (fn.blkParamCount[blockId] == 0) {
      fn.blkParamStart[blockId] = fn.argCount;
    } }
    fn.pushArg(v);
    unsafe { fn.blkParamCount[blockId] += 1; }
    return v;
  }

  addBlockParamAt(blockId: i32, v: i32, ty: i32): i32 {
    let fn = this.fn;
    this.allocValAt(v, ty, blockId, -1, 1);
    unsafe { if (fn.blkParamCount[blockId] == 0) {
      fn.blkParamStart[blockId] = fn.argCount;
    } }
    fn.pushArg(v);
    unsafe { fn.blkParamCount[blockId] += 1; }
    return v;
  }

  private linkInst(bid: i32, idx: i32): void {
    let fn = this.fn;
    unsafe { let prev = fn.blkLastInst[bid];
    fn.instBlockId[idx] = bid;
    fn.instPrev[idx] = prev;
    fn.instNext[idx] = -1;
    if (prev >= 0) {
      fn.instNext[prev] = idx;
    } else {
      fn.blkFirstInst[bid] = idx;
    }
    fn.blkLastInst[bid] = idx;
    fn.blkInstCount[bid] += 1; }
  }

  emitInstRawAt(
    dstVal: i32,
    op: i32,
    ty: i32,
    flags: i32,
    extra: i32,
    imm64: i64,
    locId: i32,
    argStart: i32,
    argCount: i32
  ): i32 {
    let fn = this.fn;
    let bid = this.curBlock;
    let idx = fn.instCount;
    fn.ensureInstCap(idx + 1);
    let dst = -1;
    if (ty != TY_MIR_VOID && dstVal >= 0) {
      dst = this.allocValAt(dstVal, ty, bid, idx, 0);
    }
    unsafe { fn.instOp[idx] = op as u16;
    fn.instFlags[idx] = flags as u16;
    fn.instTy[idx] = ty;
    fn.instDstVal[idx] = dst;
    fn.instArgStart[idx] = argStart;
    fn.instArgCount[idx] = argCount as u16;
    fn.instExtra[idx] = extra; }
    fn.setInstLocId(idx, locId);
    unsafe { fn.instImm64[idx] = imm64; }
    fn.instCount = idx + 1;
    this.linkInst(bid, idx);
    return dst;
  }

  emitInstRaw(
    op: i32,
    ty: i32,
    flags: i32,
    extra: i32,
    imm64: i64,
    locId: i32,
    argStart: i32,
    argCount: i32
  ): i32 {
    let fn = this.fn;
    let bid = this.curBlock;
    let idx = fn.instCount;
    fn.ensureInstCap(idx + 1);
    let dst = -1;
    if (ty != TY_MIR_VOID) {
      dst = this.allocVal(ty, bid, idx, 0);
    }
    unsafe { fn.instOp[idx] = op as u16;
    fn.instFlags[idx] = flags as u16;
    fn.instTy[idx] = ty;
    fn.instDstVal[idx] = dst;
    fn.instArgStart[idx] = argStart;
    fn.instArgCount[idx] = argCount as u16;
    fn.instExtra[idx] = extra; }
    fn.setInstLocId(idx, locId);
    unsafe { fn.instImm64[idx] = imm64; }
    fn.instCount = idx + 1;
    this.linkInst(bid, idx);
    return dst;
  }

  appendInst0(op: i32, ty: i32, flags: i32, extra: i32, imm64: i64, locId: i32): i32 {
    return this.emitInstRaw(op, ty, flags, extra, imm64, locId, 0, 0);
  }

  appendInst1(op: i32, ty: i32, flags: i32, extra: i32, imm64: i64, locId: i32, a0: i32): i32 {
    let s = this.fn.pushArg(a0);
    return this.emitInstRaw(op, ty, flags, extra, imm64, locId, s, 1);
  }

  appendInst2(op: i32, ty: i32, flags: i32, extra: i32, imm64: i64, locId: i32, a0: i32, a1: i32): i32 {
    let s = this.fn.pushArg(a0);
    this.fn.pushArg(a1);
    return this.emitInstRaw(op, ty, flags, extra, imm64, locId, s, 2);
  }

  appendInst3(op: i32, ty: i32, flags: i32, extra: i32, imm64: i64, locId: i32, a0: i32, a1: i32, a2: i32): i32 {
    let s = this.fn.pushArg(a0);
    this.fn.pushArg(a1);
    this.fn.pushArg(a2);
    return this.emitInstRaw(op, ty, flags, extra, imm64, locId, s, 3);
  }

  appendInstN(op: i32, ty: i32, flags: i32, extra: i32, imm64: i64, locId: i32, args: i32*, count: i32): i32 {
    let s = this.fn.argCount;
    for (let i = 0; i < count; i += 1) {
      unsafe { this.fn.pushArg(args[i]); }
    }
    return this.emitInstRaw(op, ty, flags, extra, imm64, locId, s, count);
  }

  setTermJmp(blockId: i32, target: i32, argStart: i32, argCount: i32): void {
    let fn = this.fn;
    unsafe { fn.blkTermOp[blockId] = TERM_JMP;
    fn.blkSucc0[blockId] = target;
    fn.blkSucc1[blockId] = -1;
    fn.blkCondVal[blockId] = -1;
    fn.blkRetVal[blockId] = -1;
    fn.blkArg0Start[blockId] = argStart;
    fn.blkArg0Count[blockId] = argCount;
    fn.blkArg1Start[blockId] = 0;
    fn.blkArg1Count[blockId] = 0;
    fn.blkSwitchStart[blockId] = 0;
    fn.blkSwitchCount[blockId] = 0; }
    fn.cfgDirty = 1;
  }

  setTermBr(
    blockId: i32,
    condVal: i32,
    thenBlk: i32,
    thenArgStart: i32,
    thenArgCount: i32,
    elseBlk: i32,
    elseArgStart: i32,
    elseArgCount: i32
  ): void {
    let fn = this.fn;
    unsafe { fn.blkTermOp[blockId] = TERM_BR;
    fn.blkCondVal[blockId] = condVal;
    fn.blkSucc0[blockId] = thenBlk;
    fn.blkSucc1[blockId] = elseBlk;
    fn.blkRetVal[blockId] = -1;
    fn.blkArg0Start[blockId] = thenArgStart;
    fn.blkArg0Count[blockId] = thenArgCount;
    fn.blkArg1Start[blockId] = elseArgStart;
    fn.blkArg1Count[blockId] = elseArgCount;
    fn.blkSwitchStart[blockId] = 0;
    fn.blkSwitchCount[blockId] = 0; }
    fn.cfgDirty = 1;
  }

  setTermSwitch(blockId: i32, condVal: i32, defaultBlk: i32, switchStart: i32, switchCount: i32): void {
    let fn = this.fn;
    unsafe { fn.blkTermOp[blockId] = TERM_SWITCH;
    fn.blkCondVal[blockId] = condVal;
    fn.blkSucc0[blockId] = defaultBlk;
    fn.blkSucc1[blockId] = -1;
    fn.blkRetVal[blockId] = -1;
    fn.blkArg0Start[blockId] = 0;
    fn.blkArg0Count[blockId] = 0;
    fn.blkArg1Start[blockId] = 0;
    fn.blkArg1Count[blockId] = 0;
    fn.blkSwitchStart[blockId] = switchStart;
    fn.blkSwitchCount[blockId] = switchCount; }
    fn.cfgDirty = 1;
  }

  setTermRet(blockId: i32, retVal: i32): void {
    let fn = this.fn;
    unsafe { fn.blkTermOp[blockId] = TERM_RET;
    fn.blkRetVal[blockId] = retVal;
    fn.blkCondVal[blockId] = -1;
    fn.blkSucc0[blockId] = -1;
    fn.blkSucc1[blockId] = -1;
    fn.blkArg0Start[blockId] = 0;
    fn.blkArg0Count[blockId] = 0;
    fn.blkArg1Start[blockId] = 0;
    fn.blkArg1Count[blockId] = 0;
    fn.blkSwitchStart[blockId] = 0;
    fn.blkSwitchCount[blockId] = 0; }
    fn.cfgDirty = 1;
  }

  setTermUnreachable(blockId: i32): void {
    let fn = this.fn;
    unsafe { fn.blkTermOp[blockId] = TERM_UNREACHABLE;
    fn.blkRetVal[blockId] = -1;
    fn.blkCondVal[blockId] = -1;
    fn.blkSucc0[blockId] = -1;
    fn.blkSucc1[blockId] = -1;
    fn.blkArg0Start[blockId] = 0;
    fn.blkArg0Count[blockId] = 0;
    fn.blkArg1Start[blockId] = 0;
    fn.blkArg1Count[blockId] = 0;
    fn.blkSwitchStart[blockId] = 0;
    fn.blkSwitchCount[blockId] = 0; }
    fn.cfgDirty = 1;
  }

  setTermYield(blockId: i32, yieldVal: i32): void {
    let fn = this.fn;
    unsafe { fn.blkTermOp[blockId] = TERM_YIELD;
    fn.blkRetVal[blockId] = yieldVal;
    fn.blkCondVal[blockId] = -1;
    fn.blkSucc0[blockId] = -1;
    fn.blkSucc1[blockId] = -1;
    fn.blkArg0Start[blockId] = 0;
    fn.blkArg0Count[blockId] = 0;
    fn.blkArg1Start[blockId] = 0;
    fn.blkArg1Count[blockId] = 0;
    fn.blkSwitchStart[blockId] = 0;
    fn.blkSwitchCount[blockId] = 0; }
    fn.cfgDirty = 1;
  }

  setValMeta(v: i32, aliasRegion: i32, addrSpace: i32, uniformity: i32, secLabel: i32, flags: i32): void {
    let fn = this.fn;
    if (v < 0 || v >= fn.valCount) return;
    fn.setValMetaAll(v, aliasRegion, addrSpace as u8, uniformity as u8, secLabel as u8, flags);
  }

  setValCert(v: i32, certId: i32): void {
    let fn = this.fn;
    if (v < 0 || v >= fn.valCount) return;
    fn.ensureVerifyMeta();
    unsafe { fn.vmCertId[v] = certId; }
  }
}

function hashI32(b: ByteBuffer, v: i32): void {
  b.writeByte(v & 0xff);
  b.writeByte((v >> 8) & 0xff);
  b.writeByte((v >> 16) & 0xff);
  b.writeByte((v >> 24) & 0xff);
}

function hashI64(b: ByteBuffer, v: i64): void {
  hashI32(b, (v & (0xffffffff as i64)) as i32);
  hashI32(b, ((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
}

export function computeFuncCanonicalHash(mod: MirModule, fn: MirFunc): String {
  let b = new ByteBuffer(256);
  hashI32(b, fn.sigTy);
  hashI32(b, fn.retTy);
  hashI32(b, fn.linkage);
  hashI32(b, fn.cc);
  hashI32(b, fn.effectMask);
  if (fn.wgSizeX > 0 || fn.wgSizeY > 0 || fn.wgSizeZ > 0) {
    hashI32(b, fn.wgSizeX);
    hashI32(b, fn.wgSizeY);
    hashI32(b, fn.wgSizeZ);
  }
  hashI32(b, fn.paramCount);
  for (let p = 0; p < fn.paramCount; p += 1) {
    unsafe { hashI32(b, fn.valTy[fn.paramValStart + p]); }
  }
  hashI32(b, fn.regCount);
  for (let r = 0; r < fn.regCount; r += 1) {
    unsafe { hashI32(b, fn.regKind[r]);
    hashI32(b, fn.regParent[r]);
    hashI32(b, fn.regEffectMask[r]);
    hashI32(b, fn.regUniformity[r]);
    hashI32(b, fn.regDialectId[r]); }
  }
  hashI32(b, fn.blkCount);
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { hashI32(b, fn.blkRegionId[bi]);
    let pc = fn.blkParamCount[bi];
    hashI32(b, pc);
    for (let pi = 0; pi < pc; pi += 1) {
      let pv = fn.argPool[fn.blkParamStart[bi] + pi];
      hashI32(b, fn.valTy[pv]);
    }
    hashI32(b, fn.blkInstCount[bi]);
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      hashI32(b, fn.instOp[ii] as i32);
      hashI32(b, fn.instFlags[ii] as i32);
      hashI32(b, fn.instTy[ii]);
      hashI32(b, fn.instExtra[ii]);
      hashI64(b, fn.instImm64[ii]);
      let ac = fn.instArgCount[ii] as i32;
      hashI32(b, ac);
      let as0 = fn.instArgStart[ii];
      for (let ai = 0; ai < ac; ai += 1) {
        hashI32(b, fn.argPool[as0 + ai]);
      }
      ii = fn.instNext[ii];
    }
    hashI32(b, fn.blkTermOp[bi]);
    hashI32(b, fn.blkCondVal[bi]);
    hashI32(b, fn.blkRetVal[bi]);
    hashI32(b, fn.blkSucc0[bi]);
    hashI32(b, fn.blkSucc1[bi]);
    let a0c = fn.blkArg0Count[bi];
    hashI32(b, a0c);
    for (let i = 0; i < a0c; i += 1) hashI32(b, fn.argPool[fn.blkArg0Start[bi] + i]);
    let a1c = fn.blkArg1Count[bi];
    hashI32(b, a1c);
    for (let i = 0; i < a1c; i += 1) hashI32(b, fn.argPool[fn.blkArg1Start[bi] + i]);
    let sc = fn.blkSwitchCount[bi];
    hashI32(b, sc);
    for (let i = 0; i < sc; i += 1) {
      hashI64(b, fn.switchVals[fn.blkSwitchStart[bi] + i]);
      hashI32(b, fn.switchTargets[fn.blkSwitchStart[bi] + i]);
    } }
  }
  let hex = sha256Hex(b.toView());
  fn.canonicalSha256 = hex;
  // Touch mod to keep signature stable for future module-type-table hashing.
  if (mod.tyCount < 0) return "";
  return hex;
}
