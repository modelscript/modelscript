// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat Struct-of-Arrays (SoA) SSA IR with CFG, Dominator Tree, Loop Nest,
// and Semantic Side-Tables (ownership alias regions, no-trap, vector types).
import { scratchAlloc as alloc } from "../../stage0/arena";

// Instruction opcodes
export const OP_NOP: i32 = 0;
export const OP_CONST_I64: i32 = 1;
export const OP_CONST_F64: i32 = 2;
export const OP_STR_ADDR: i32 = 3;
export const OP_PARAM: i32 = 4;
export const OP_BLK_PARAM: i32 = 5;
export const OP_COPY: i32 = 6;

export const OP_ADD: i32 = 10;
export const OP_SUB: i32 = 11;
export const OP_MUL: i32 = 12;
export const OP_SDIV: i32 = 13;
export const OP_SREM: i32 = 14;
export const OP_AND: i32 = 15;
export const OP_OR: i32 = 16;
export const OP_XOR: i32 = 17;
export const OP_SHL: i32 = 18;
export const OP_ASHR: i32 = 19;
export const OP_NEG: i32 = 20;
export const OP_NOT: i32 = 21;
export const OP_LNOT: i32 = 22;

export const OP_FADD: i32 = 25;
export const OP_FSUB: i32 = 26;
export const OP_FMUL: i32 = 27;
export const OP_FDIV: i32 = 28;
export const OP_FMA: i32 = 29;
export const OP_FNEG: i32 = 30;

export const OP_CMP: i32 = 31;
export const OP_FCMP: i32 = 32;
export const OP_SELECT: i32 = 33;
export const OP_ITOF: i32 = 34;
export const OP_FTOI: i32 = 35;
export const OP_SEXT: i32 = 36;

export const OP_LOAD: i32 = 40;
export const OP_STORE: i32 = 41;
export const OP_LOAD_GLOBAL: i32 = 42;
export const OP_STORE_GLOBAL: i32 = 43;

export const OP_CALL: i32 = 45;

// Builtin special fnIdx codes for OP_CALL
export const BUILTIN_HOST_PRINT: i32 = -100;
export const BUILTIN_HOST_EPRINT: i32 = -101;
export const BUILTIN_HOST_EXIT: i32 = -102;
export const BUILTIN_HOST_TIME_NS: i32 = -103;

// 2-wide f64 SSE2 vector opcodes
export const OP_VEC_LOAD: i32 = 50;
export const OP_VEC_STORE: i32 = 51;
export const OP_VEC_ADD: i32 = 52;
export const OP_VEC_SUB: i32 = 53;
export const OP_VEC_MUL: i32 = 54;
export const OP_VEC_FMA: i32 = 55;
export const OP_VEC_SPLAT: i32 = 56;
export const OP_VEC_HADD: i32 = 57;

// Comparison condition codes (aux on OP_CMP / OP_FCMP)
export const CC_EQ: i32 = 0;
export const CC_NE: i32 = 1;
export const CC_LT: i32 = 2;
export const CC_LE: i32 = 3;
export const CC_GT: i32 = 4;
export const CC_GE: i32 = 5;

// Block terminators
export const TERM_NONE: i32 = 0;
export const TERM_JMP: i32 = 1;
export const TERM_BR: i32 = 2;
export const TERM_RET: i32 = 3;
export const TERM_UNREACHABLE: i32 = 4;

// Value & instruction semantic flags
export const VF_NOALIAS: i32 = 1;
export const VF_NOTRAP: i32 = 2;
export const VF_NONZERO: i32 = 4;
export const VF_CONST: i32 = 8;
export const VF_VEC2: i32 = 16;
export const VF_VEC4: i32 = 32;

export const IF_NOALIAS: i32 = 1;
export const IF_NOTRAP: i32 = 2;
export const IF_PURE: i32 = 4;
export const IF_DEAD: i32 = 8;
export const IF_MMIO: i32 = 16;

export struct SsaBlock {
  id: i32;
  firstInst: i32;
  lastInst: i32;
  termOp: i32;
  succ0: i32;
  succ1: i32;
  condVal: i32;
  retVal: i32;
  paramStart: i32;
  paramCount: i32;
  jmpArg0Start: i32;
  jmpArg0Count: i32;
  jmpArg1Start: i32;
  jmpArg1Count: i32;
  predStart: i32;
  predCount: i32;
  loopDepth: i32;
  idom: i32;
  loopHeaderId: i32;
}

export struct SsaInst {
  op: i32;
  ty: i32;
  dstVal: i32;
  arg0: i32;
  arg1: i32;
  arg2: i32;
  imm64: i64;
  aux: i32;
  aliasRegion: i32;
  flags: i32;
  blockId: i32;
  prevInst: i32;
  nextInst: i32;
}

export struct SsaFunc {
  fnIdx: i32;
  paramCount: i32;
  retType: i32;

  blocksPtr: usize;
  blockCount: i32;
  blockCap: i32;

  instsPtr: usize;
  instCount: i32;
  instCap: i32;

  valCount: i32;
  valCap: i32;
  valTypePtr: ptr<i32>;
  valDefInstPtr: ptr<i32>;
  valAliasRegionPtr: ptr<i32>;
  valFlagsPtr: ptr<i32>;
  valConstPtr: ptr<i64>;

  blockParamsPtr: ptr<i32>;
  blockParamCount: i32;
  blockParamCap: i32;

  jmpArgsPtr: ptr<i32>;
  jmpArgCount: i32;
  jmpArgCap: i32;

  callArgsPtr: ptr<i32>;
  callArgCount: i32;
  callArgCap: i32;

  predsPtr: ptr<i32>;
  predCount: i32;
  predCap: i32;

  idomPtr: ptr<i32>;
  loopDepthPtr: ptr<i32>;
  rpoPtr: ptr<i32>;
  rpoCount: i32;
  rpoPosPtr: ptr<i32>;
}

@unsafe
function copyMemBytes(dst: usize, src: usize, bytes: i32): void {
  let i: i32 = 0;
  while (i + 8 <= bytes) {
    store<i64>(dst + (i as usize), load<i64>(src + (i as usize)));
    i += 8;
  }
  while (i < bytes) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    i += 1;
  }
}

@unsafe
export function ssaFuncNew(fnIdx: i32, paramCount: i32, retType: i32): usize {
  let fPtr: usize = alloc(sizeof(SsaFunc));
  let f: SsaFunc = changetype<SsaFunc>(fPtr);
  f.fnIdx = fnIdx;
  f.paramCount = paramCount;
  f.retType = retType;

  f.blockCap = 64;
  f.blockCount = 0;
  f.blocksPtr = alloc(f.blockCap * sizeof(SsaBlock));

  f.instCap = 512;
  f.instCount = 0;
  f.instsPtr = alloc(f.instCap * sizeof(SsaInst));

  f.valCap = 512;
  f.valCount = 0;
  f.valTypePtr = alloc(f.valCap * 4) as ptr<i32>;
  f.valDefInstPtr = alloc(f.valCap * 4) as ptr<i32>;
  f.valAliasRegionPtr = alloc(f.valCap * 4) as ptr<i32>;
  f.valFlagsPtr = alloc(f.valCap * 4) as ptr<i32>;
  f.valConstPtr = alloc(f.valCap * 8) as ptr<i64>;

  f.blockParamCap = 256;
  f.blockParamCount = 0;
  f.blockParamsPtr = alloc(f.blockParamCap * 4) as ptr<i32>;

  f.jmpArgCap = 512;
  f.jmpArgCount = 0;
  f.jmpArgsPtr = alloc(f.jmpArgCap * 4) as ptr<i32>;

  f.callArgCap = 512;
  f.callArgCount = 0;
  f.callArgsPtr = alloc(f.callArgCap * 4) as ptr<i32>;

  f.predCap = 256;
  f.predCount = 0;
  f.predsPtr = alloc(f.predCap * 4) as ptr<i32>;

  f.idomPtr = alloc(f.blockCap * 4) as ptr<i32>;
  f.loopDepthPtr = alloc(f.blockCap * 4) as ptr<i32>;
  f.rpoPtr = alloc(f.blockCap * 4) as ptr<i32>;
  f.rpoPosPtr = alloc(f.blockCap * 4) as ptr<i32>;
  f.rpoCount = 0;

  return fPtr;
}

@unsafe
export function ssaBlockPtr(f: SsaFunc, blockId: i32): usize {
  return f.blocksPtr + ((blockId * sizeof(SsaBlock)) as usize);
}

@unsafe
export function ssaInstPtr(f: SsaFunc, instId: i32): usize {
  return f.instsPtr + ((instId * sizeof(SsaInst)) as usize);
}

@unsafe
function ensureBlockCap(f: SsaFunc, need: i32): void {
  if (need <= f.blockCap) return;
  let newCap: i32 = f.blockCap * 2;
  while (newCap < need) newCap *= 2;
  let nb: usize = alloc(newCap * sizeof(SsaBlock));
  copyMemBytes(nb, f.blocksPtr, f.blockCount * sizeof(SsaBlock));
  f.blocksPtr = nb;

  let ni: usize = alloc(newCap * 4);
  copyMemBytes(ni, f.idomPtr as usize, f.blockCap * 4);
  f.idomPtr = ni as ptr<i32>;

  let nl: usize = alloc(newCap * 4);
  copyMemBytes(nl, f.loopDepthPtr as usize, f.blockCap * 4);
  f.loopDepthPtr = nl as ptr<i32>;

  let nr: usize = alloc(newCap * 4);
  copyMemBytes(nr, f.rpoPtr as usize, f.blockCap * 4);
  f.rpoPtr = nr as ptr<i32>;

  let np: usize = alloc(newCap * 4);
  copyMemBytes(np, f.rpoPosPtr as usize, f.blockCap * 4);
  f.rpoPosPtr = np as ptr<i32>;

  f.blockCap = newCap;
}

@unsafe
function ensureInstCap(f: SsaFunc, need: i32): void {
  if (need <= f.instCap) return;
  let newCap: i32 = f.instCap * 2;
  while (newCap < need) newCap *= 2;
  let ni: usize = alloc(newCap * sizeof(SsaInst));
  copyMemBytes(ni, f.instsPtr, f.instCount * sizeof(SsaInst));
  f.instsPtr = ni;
  f.instCap = newCap;
}

@unsafe
function ensureValCap(f: SsaFunc, need: i32): void {
  if (need <= f.valCap) return;
  let newCap: i32 = f.valCap * 2;
  while (newCap < need) newCap *= 2;

  let vt: usize = alloc(newCap * 4);
  copyMemBytes(vt, f.valTypePtr as usize, f.valCount * 4);
  f.valTypePtr = vt as ptr<i32>;

  let vd: usize = alloc(newCap * 4);
  copyMemBytes(vd, f.valDefInstPtr as usize, f.valCount * 4);
  f.valDefInstPtr = vd as ptr<i32>;

  let va: usize = alloc(newCap * 4);
  copyMemBytes(va, f.valAliasRegionPtr as usize, f.valCount * 4);
  f.valAliasRegionPtr = va as ptr<i32>;

  let vf: usize = alloc(newCap * 4);
  copyMemBytes(vf, f.valFlagsPtr as usize, f.valCount * 4);
  f.valFlagsPtr = vf as ptr<i32>;

  let vc: usize = alloc(newCap * 8);
  copyMemBytes(vc, f.valConstPtr as usize, f.valCount * 8);
  f.valConstPtr = vc as ptr<i64>;

  f.valCap = newCap;
}

@unsafe
export function ssaAllocJmpArgs(f: SsaFunc, count: i32): i32 {
  if (count <= 0) return 0;
  let need: i32 = f.jmpArgCount + count;
  if (need > f.jmpArgCap) {
    let newCap: i32 = f.jmpArgCap * 2;
    while (newCap < need) newCap *= 2;
    let na: usize = alloc(newCap * 4);
    copyMemBytes(na, f.jmpArgsPtr as usize, f.jmpArgCount * 4);
    f.jmpArgsPtr = na as ptr<i32>;
    f.jmpArgCap = newCap;
  }
  let start: i32 = f.jmpArgCount;
  f.jmpArgCount += count;
  return start;
}

@unsafe
export function ssaAllocCallArgs(f: SsaFunc, count: i32): i32 {
  if (count <= 0) return 0;
  let need: i32 = f.callArgCount + count;
  if (need > f.callArgCap) {
    let newCap: i32 = f.callArgCap * 2;
    while (newCap < need) newCap *= 2;
    let na: usize = alloc(newCap * 4);
    copyMemBytes(na, f.callArgsPtr as usize, f.callArgCount * 4);
    f.callArgsPtr = na as ptr<i32>;
    f.callArgCap = newCap;
  }
  let start: i32 = f.callArgCount;
  f.callArgCount += count;
  return start;
}

@unsafe
export function ssaAllocBlockParams(f: SsaFunc, count: i32): i32 {
  if (count <= 0) return 0;
  let need: i32 = f.blockParamCount + count;
  if (need > f.blockParamCap) {
    let newCap: i32 = f.blockParamCap * 2;
    while (newCap < need) newCap *= 2;
    let na: usize = alloc(newCap * 4);
    copyMemBytes(na, f.blockParamsPtr as usize, f.blockParamCount * 4);
    f.blockParamsPtr = na as ptr<i32>;
    f.blockParamCap = newCap;
  }
  let start: i32 = f.blockParamCount;
  f.blockParamCount += count;
  return start;
}

@unsafe
export function ssaNewVal(f: SsaFunc, ty: i32): i32 {
  let v: i32 = f.valCount;
  ensureValCap(f, v + 1);
  f.valCount = v + 1;
  f.valTypePtr[v] = ty;
  f.valDefInstPtr[v] = -1;
  f.valAliasRegionPtr[v] = 0;
  f.valFlagsPtr[v] = 0;
  f.valConstPtr[v] = 0 as i64;
  return v;
}

@unsafe
export function ssaAddBlock(f: SsaFunc): i32 {
  let id: i32 = f.blockCount;
  ensureBlockCap(f, id + 1);
  f.blockCount = id + 1;
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, id));
  blk.id = id;
  blk.firstInst = -1;
  blk.lastInst = -1;
  blk.termOp = TERM_NONE;
  blk.succ0 = -1;
  blk.succ1 = -1;
  blk.condVal = -1;
  blk.retVal = -1;
  blk.paramStart = 0;
  blk.paramCount = 0;
  blk.jmpArg0Start = 0;
  blk.jmpArg0Count = 0;
  blk.jmpArg1Start = 0;
  blk.jmpArg1Count = 0;
  blk.predStart = 0;
  blk.predCount = 0;
  blk.loopDepth = 0;
  blk.idom = -1;
  blk.loopHeaderId = -1;
  f.idomPtr[id] = -1;
  f.loopDepthPtr[id] = 0;
  return id;
}

@unsafe
export function ssaIsPureOp(op: i32): bool {
  if (op >= OP_CONST_I64 && op <= OP_FNEG) {
    return op != OP_PARAM && op != OP_BLK_PARAM;
  }
  if (op >= OP_CMP && op <= OP_SEXT) return true;
  if (op >= OP_VEC_ADD && op <= OP_VEC_HADD) return true;
  return false;
}

@unsafe
export function ssaAddInst(
  f: SsaFunc,
  blockId: i32,
  op: i32,
  ty: i32,
  arg0: i32,
  arg1: i32,
  arg2: i32,
  imm64: i64,
  aux: i32,
  hasDst: bool
): i32 {
  let id: i32 = f.instCount;
  ensureInstCap(f, id + 1);
  f.instCount = id + 1;

  let dst: i32 = -1;
  if (hasDst) {
    dst = ssaNewVal(f, ty);
    f.valDefInstPtr[dst] = id;
    if (op == OP_CONST_I64 || op == OP_CONST_F64) {
      f.valFlagsPtr[dst] = f.valFlagsPtr[dst] | VF_CONST;
      f.valConstPtr[dst] = imm64;
    }
  }

  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, id));
  inst.op = op;
  inst.ty = ty;
  inst.dstVal = dst;
  inst.arg0 = arg0;
  inst.arg1 = arg1;
  inst.arg2 = arg2;
  inst.imm64 = imm64;
  inst.aux = aux;
  inst.aliasRegion = 0;
  inst.flags = ssaIsPureOp(op) ? IF_PURE : 0;
  inst.blockId = blockId;

  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  let tail: i32 = blk.lastInst;
  inst.prevInst = tail;
  inst.nextInst = -1;
  if (tail >= 0) {
    changetype<SsaInst>(ssaInstPtr(f, tail)).nextInst = id;
  } else {
    blk.firstInst = id;
  }
  blk.lastInst = id;
  return id;
}

@unsafe
export function ssaInsertBefore(
  f: SsaFunc,
  blockId: i32,
  beforeInstId: i32,
  op: i32,
  ty: i32,
  arg0: i32,
  arg1: i32,
  arg2: i32,
  imm64: i64,
  aux: i32,
  hasDst: bool
): i32 {
  if (beforeInstId < 0) {
    return ssaAddInst(f, blockId, op, ty, arg0, arg1, arg2, imm64, aux, hasDst);
  }
  let id: i32 = f.instCount;
  ensureInstCap(f, id + 1);
  f.instCount = id + 1;

  let dst: i32 = -1;
  if (hasDst) {
    dst = ssaNewVal(f, ty);
    f.valDefInstPtr[dst] = id;
    if (op == OP_CONST_I64 || op == OP_CONST_F64) {
      f.valFlagsPtr[dst] = f.valFlagsPtr[dst] | VF_CONST;
      f.valConstPtr[dst] = imm64;
    }
  }

  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, id));
  inst.op = op;
  inst.ty = ty;
  inst.dstVal = dst;
  inst.arg0 = arg0;
  inst.arg1 = arg1;
  inst.arg2 = arg2;
  inst.imm64 = imm64;
  inst.aux = aux;
  inst.aliasRegion = 0;
  inst.flags = ssaIsPureOp(op) ? IF_PURE : 0;
  inst.blockId = blockId;

  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  let bInst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, beforeInstId));
  let prevId: i32 = bInst.prevInst;
  inst.prevInst = prevId;
  inst.nextInst = beforeInstId;
  bInst.prevInst = id;
  if (prevId >= 0) {
    changetype<SsaInst>(ssaInstPtr(f, prevId)).nextInst = id;
  } else {
    blk.firstInst = id;
  }
  return id;
}

@unsafe
export function ssaRemoveInst(f: SsaFunc, instId: i32): void {
  if (instId < 0 || instId >= f.instCount) return;
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
  if (inst.blockId < 0) return;
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, inst.blockId));
  let p: i32 = inst.prevInst;
  let n: i32 = inst.nextInst;
  if (p >= 0) changetype<SsaInst>(ssaInstPtr(f, p)).nextInst = n;
  else blk.firstInst = n;
  if (n >= 0) changetype<SsaInst>(ssaInstPtr(f, n)).prevInst = p;
  else blk.lastInst = p;
  inst.op = OP_NOP;
  inst.flags = inst.flags | IF_DEAD;
  inst.blockId = -1;
  inst.prevInst = -1;
  inst.nextInst = -1;
}

@unsafe
export function ssaAppendExistingInst(f: SsaFunc, blockId: i32, instId: i32): void {
  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(f, instId));
  // Unlink from old block if still linked
  if (inst.blockId >= 0) {
    let oldBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, inst.blockId));
    let p: i32 = inst.prevInst;
    let n: i32 = inst.nextInst;
    if (p >= 0) changetype<SsaInst>(ssaInstPtr(f, p)).nextInst = n;
    else oldBlk.firstInst = n;
    if (n >= 0) changetype<SsaInst>(ssaInstPtr(f, n)).prevInst = p;
    else oldBlk.lastInst = p;
  }
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  let tail: i32 = blk.lastInst;
  inst.blockId = blockId;
  inst.prevInst = tail;
  inst.nextInst = -1;
  if (tail >= 0) changetype<SsaInst>(ssaInstPtr(f, tail)).nextInst = instId;
  else blk.firstInst = instId;
  blk.lastInst = instId;
}

@unsafe
export function ssaAddBlockParam(f: SsaFunc, blockId: i32, ty: i32): i32 {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  let pIdx: i32 = blk.paramCount;
  // Insert OP_BLK_PARAM after existing OP_BLK_PARAMs (or at head of block)
  let insertBeforeId: i32 = blk.firstInst;
  while (insertBeforeId >= 0) {
    let cur: SsaInst = changetype<SsaInst>(ssaInstPtr(f, insertBeforeId));
    if (cur.op != OP_BLK_PARAM) break;
    insertBeforeId = cur.nextInst;
  }
  let instId: i32 = ssaInsertBefore(f, blockId, insertBeforeId, OP_BLK_PARAM, ty, -1, -1, -1, 0 as i64, pIdx, true);
  let valId: i32 = changetype<SsaInst>(ssaInstPtr(f, instId)).dstVal;

  // Rebuild contiguous slice if needed or append if paramStart+paramCount == blockParamCount
  if (blk.paramCount == 0) {
    blk.paramStart = ssaAllocBlockParams(f, 1);
    blk.paramCount = 1;
    f.blockParamsPtr[blk.paramStart] = valId;
  } else if (blk.paramStart + blk.paramCount == f.blockParamCount) {
    let s: i32 = ssaAllocBlockParams(f, 1);
    f.blockParamsPtr[s] = valId;
    blk.paramCount += 1;
  } else {
    let newStart: i32 = ssaAllocBlockParams(f, blk.paramCount + 1);
    for (let i: i32 = 0; i < blk.paramCount; i++) {
      f.blockParamsPtr[newStart + i] = f.blockParamsPtr[blk.paramStart + i];
    }
    f.blockParamsPtr[newStart + blk.paramCount] = valId;
    blk.paramStart = newStart;
    blk.paramCount += 1;
  }
  return valId;
}

@unsafe
export function ssaSetTermJmp(f: SsaFunc, blockId: i32, targetBlock: i32, argStart: i32, argCount: i32): void {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  blk.termOp = TERM_JMP;
  blk.succ0 = targetBlock;
  blk.succ1 = -1;
  blk.condVal = -1;
  blk.retVal = -1;
  blk.jmpArg0Start = argStart;
  blk.jmpArg0Count = argCount;
  blk.jmpArg1Start = 0;
  blk.jmpArg1Count = 0;
}

@unsafe
export function ssaSetTermBr(
  f: SsaFunc,
  blockId: i32,
  condVal: i32,
  thenBlock: i32,
  thenArgStart: i32,
  thenArgCount: i32,
  elseBlock: i32,
  elseArgStart: i32,
  elseArgCount: i32
): void {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  blk.termOp = TERM_BR;
  blk.condVal = condVal;
  blk.succ0 = thenBlock;
  blk.succ1 = elseBlock;
  blk.retVal = -1;
  blk.jmpArg0Start = thenArgStart;
  blk.jmpArg0Count = thenArgCount;
  blk.jmpArg1Start = elseArgStart;
  blk.jmpArg1Count = elseArgCount;
}

@unsafe
export function ssaSetTermRet(f: SsaFunc, blockId: i32, retVal: i32): void {
  let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, blockId));
  blk.termOp = TERM_RET;
  blk.succ0 = -1;
  blk.succ1 = -1;
  blk.condVal = -1;
  blk.retVal = retVal;
  blk.jmpArg0Start = 0;
  blk.jmpArg0Count = 0;
  blk.jmpArg1Start = 0;
  blk.jmpArg1Count = 0;
}

@unsafe
export function ssaComputeRpoAndPreds(fnPtr: usize): void {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  let n: i32 = f.blockCount;
  if (n <= 0) {
    f.rpoCount = 0;
    return;
  }

  let visited: ptr<i32> = alloc(n * 4) as ptr<i32>;
  let postOrder: ptr<i32> = alloc(n * 4) as ptr<i32>;
  let stackCap: i32 = n * 2 + 4;
  let stackBlk: ptr<i32> = alloc(stackCap * 4) as ptr<i32>;
  let stackState: ptr<i32> = alloc(stackCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) {
    visited[i] = 0;
    f.rpoPosPtr[i] = -1;
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, i));
    blk.predCount = 0;
    blk.predStart = 0;
  }

  // Iterative DFS post-order from block 0 (mark visited on expansion, not push)
  let sp: i32 = 0;
  let poCount: i32 = 0;
  stackBlk[0] = 0;
  stackState[0] = 0;
  sp = 1;

  while (sp > 0) {
    let top: i32 = sp - 1;
    let bId: i32 = stackBlk[top];
    let st: i32 = stackState[top];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));

    if (st == 0) {
      if (visited[bId] != 0) {
        sp -= 1;
        continue;
      }
      visited[bId] = 1;
      stackState[top] = 1;
      // Push succ1 first so succ0 is expanded first (better RPO layout)
      if (blk.succ1 >= 0 && blk.succ1 < n && visited[blk.succ1] == 0) {
        stackBlk[sp] = blk.succ1;
        stackState[sp] = 0;
        sp += 1;
      }
      if (blk.succ0 >= 0 && blk.succ0 < n && visited[blk.succ0] == 0) {
        stackBlk[sp] = blk.succ0;
        stackState[sp] = 0;
        sp += 1;
      }
    } else {
      sp -= 1;
      postOrder[poCount] = bId;
      poCount += 1;
    }
  }

  f.rpoCount = poCount;
  for (let i: i32 = 0; i < poCount; i++) {
    let bId: i32 = postOrder[poCount - 1 - i];
    f.rpoPtr[i] = bId;
    f.rpoPosPtr[bId] = i;
  }

  // Count predecessors across reachable blocks
  let totalPreds: i32 = 0;
  for (let ri: i32 = 0; ri < poCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    if (blk.succ0 >= 0 && f.rpoPosPtr[blk.succ0] >= 0) {
      changetype<SsaBlock>(ssaBlockPtr(f, blk.succ0)).predCount += 1;
      totalPreds += 1;
    }
    if (blk.succ1 >= 0 && blk.succ1 != blk.succ0 && f.rpoPosPtr[blk.succ1] >= 0) {
      changetype<SsaBlock>(ssaBlockPtr(f, blk.succ1)).predCount += 1;
      totalPreds += 1;
    }
  }

  if (totalPreds > f.predCap) {
    let newCap: i32 = f.predCap * 2;
    while (newCap < totalPreds) newCap *= 2;
    f.predsPtr = alloc(newCap * 4) as ptr<i32>;
    f.predCap = newCap;
  }
  f.predCount = totalPreds;

  let curOff: i32 = 0;
  let writeCursor: ptr<i32> = alloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) {
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, i));
    blk.predStart = curOff;
    writeCursor[i] = curOff;
    curOff += blk.predCount;
  }

  for (let ri: i32 = 0; ri < poCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
    if (blk.succ0 >= 0 && f.rpoPosPtr[blk.succ0] >= 0) {
      let s0: i32 = blk.succ0;
      let pos: i32 = writeCursor[s0];
      f.predsPtr[pos] = bId;
      writeCursor[s0] = pos + 1;
    }
    if (blk.succ1 >= 0 && blk.succ1 != blk.succ0 && f.rpoPosPtr[blk.succ1] >= 0) {
      let s1: i32 = blk.succ1;
      let pos: i32 = writeCursor[s1];
      f.predsPtr[pos] = bId;
      writeCursor[s1] = pos + 1;
    }
  }
}

@unsafe
function intersectDom(f: SsaFunc, b1: i32, b2: i32): i32 {
  let f1: i32 = b1;
  let f2: i32 = b2;
  while (f1 != f2) {
    while (f.rpoPosPtr[f1] > f.rpoPosPtr[f2]) {
      f1 = f.idomPtr[f1];
      if (f1 < 0) return 0;
    }
    while (f.rpoPosPtr[f2] > f.rpoPosPtr[f1]) {
      f2 = f.idomPtr[f2];
      if (f2 < 0) return 0;
    }
  }
  return f1;
}

@unsafe
export function ssaComputeDomTree(fnPtr: usize): void {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  let n: i32 = f.blockCount;
  if (n <= 0 || f.rpoCount <= 0) return;

  for (let i: i32 = 0; i < n; i++) {
    f.idomPtr[i] = -1;
    changetype<SsaBlock>(ssaBlockPtr(f, i)).idom = -1;
  }
  f.idomPtr[0] = 0;
  changetype<SsaBlock>(ssaBlockPtr(f, 0)).idom = 0;

  let changed: bool = true;
  let iters: i32 = 0;
  while (changed && iters < 64) {
    changed = false;
    iters += 1;
    for (let ri: i32 = 1; ri < f.rpoCount; ri++) {
      let bId: i32 = f.rpoPtr[ri];
      let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, bId));
      let newIdom: i32 = -1;
      for (let pi: i32 = 0; pi < blk.predCount; pi++) {
        let p: i32 = f.predsPtr[blk.predStart + pi];
        if (f.idomPtr[p] >= 0) {
          if (newIdom < 0) newIdom = p;
          else newIdom = intersectDom(f, p, newIdom);
        }
      }
      if (newIdom >= 0 && f.idomPtr[bId] != newIdom) {
        f.idomPtr[bId] = newIdom;
        blk.idom = newIdom;
        changed = true;
      }
    }
  }
  for (let i: i32 = 0; i < n; i++) {
    changetype<SsaBlock>(ssaBlockPtr(f, i)).idom = f.idomPtr[i];
  }
}

@unsafe
export function ssaDominates(fnPtr: usize, a: i32, b: i32): bool {
  if (a < 0 || b < 0) return false;
  if (a == b) return true;
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  let cur: i32 = b;
  let steps: i32 = 0;
  while (cur > 0 && steps < f.blockCount + 2) {
    if (cur == a) return true;
    let p: i32 = f.idomPtr[cur];
    if (p == cur || p < 0) break;
    cur = p;
    steps += 1;
  }
  return cur == a;
}

@unsafe
export function ssaComputeLoops(fnPtr: usize): void {
  let f: SsaFunc = changetype<SsaFunc>(fnPtr);
  let n: i32 = f.blockCount;
  if (n <= 0) return;

  for (let i: i32 = 0; i < n; i++) {
    f.loopDepthPtr[i] = 0;
    let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, i));
    blk.loopDepth = 0;
    blk.loopHeaderId = -1;
  }

  let work: ptr<i32> = alloc(n * 4) as ptr<i32>;
  let inLoop: ptr<i32> = alloc(n * 4) as ptr<i32>;

  // Backedge u -> h where h dominates u
  for (let hi: i32 = 0; hi < f.rpoCount; hi++) {
    let h: i32 = f.rpoPtr[hi];
    let hBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, h));
    let hasBackedge: bool = false;
    for (let i: i32 = 0; i < n; i++) inLoop[i] = 0;
    let wp: i32 = 0;

    for (let pi: i32 = 0; pi < hBlk.predCount; pi++) {
      let u: i32 = f.predsPtr[hBlk.predStart + pi];
      if (ssaDominates(fnPtr, h, u)) {
        hasBackedge = true;
        if (inLoop[u] == 0) {
          inLoop[u] = 1;
          work[wp] = u;
          wp += 1;
        }
      }
    }
    if (!hasBackedge) continue;
    inLoop[h] = 1;
    while (wp > 0) {
      wp -= 1;
      let cur: i32 = work[wp];
      if (cur == h) continue;
      let cBlk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, cur));
      for (let pi: i32 = 0; pi < cBlk.predCount; pi++) {
        let p: i32 = f.predsPtr[cBlk.predStart + pi];
        if (inLoop[p] == 0 && f.rpoPosPtr[p] >= 0) {
          inLoop[p] = 1;
          work[wp] = p;
          wp += 1;
        }
      }
    }
    for (let i: i32 = 0; i < n; i++) {
      if (inLoop[i] != 0) {
        f.loopDepthPtr[i] += 1;
        let b: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(f, i));
        b.loopDepth = f.loopDepthPtr[i];
        if (b.loopHeaderId < 0) b.loopHeaderId = h;
      }
    }
  }
}
