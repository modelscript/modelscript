// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA MIR -> SPIR-V 1.3 (0x07230203) Compute Shader Emitter.
// Strictly validated against /usr/bin/spirv-val and --target-env vulkan1.2.
// Uses Vulkan 1.2 StorageBuffer+Block & Uniform+Block descriptors, deduplicated
// types/constants, and guaranteed-structured loop-switch CFG emission. Zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import {
  BUILTIN_LOCAL_ID_X,
  BUILTIN_SUBGROUP_ID,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_WORKGROUP_ID_X,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
} from "../ir/types";
import { MirFunc, MirModule } from "../ir/mir";
import {
  CAST_BITCAST,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_SITOFP,
  CAST_UITOFP,
  CC_KERNEL,
  LINK_EXPORT,
  LINK_IMPORT,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BARRIER,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_BOOL,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VOID,
  SG_BALLOT,
  SG_REDUCE_ADD_F32,
  SG_REDUCE_MAX_F32,
  SG_REDUCE_MIN_F32,
  SG_SHUFFLE_F32,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_I32,
  TY_MIR_U32,
  TY_MIR_VOID,
  instIsVolatile,
} from "../ir/mir-types";

const SPV_MAGIC: i32 = 0x07230203;
const SPV_VER_1_3: i32 = 0x00010300;
const SPV_GEN: i32 = 0x004D5300;

// SPIR-V Storage Classes
const SC_UNIFORM_CONST: i32 = 0;
const SC_INPUT: i32 = 1;
const SC_UNIFORM: i32 = 2;
const SC_WORKGROUP: i32 = 4;
const SC_FUNCTION: i32 = 7;
const SC_STORAGE_BUFFER: i32 = 12;

function w32(b: ByteBuffer, v: i32): void {
  b.writeByte(v & 0xff);
  b.writeByte((v >> 8) & 0xff);
  b.writeByte((v >> 16) & 0xff);
  b.writeByte((v >> 24) & 0xff);
}

function wOp(b: ByteBuffer, op: i32, wc: i32): void {
  w32(b, (wc << 16) | (op & 0xffff));
}

function wStrWords(b: ByteBuffer, ptr: usize, len: i32): void {
  let s = ptr as u8*;
  let i = 0;
  while (i < len) {
    let w = 0;
    for (let k = 0; k < 4; k += 1) {
      if (i + k < len) w = w | ((s[i + k] as i32) << (k * 8));
    }
    w32(b, w);
    i += 4;
  }
  if ((len % 4) == 0) w32(b, 0);
}

function strWordCount(len: i32): i32 {
  return (len / 4) + 1;
}

function bitsToF64S(bits: i64): f64 {
  let p = alloc(8) as i64*;
  p[0] = bits;
  return (p as f64*)[0];
}

function f64BitsToF32Word(bits: i64): i32 {
  let f: f32 = bitsToF64S(bits) as f32;
  let p = alloc(4) as f32*;
  p[0] = f;
  return (p as i32*)[0];
}

function selectSpvKernel(mod: MirModule): i32 {
  let firstExp = -1;
  let firstDef = -1;
  for (let i = 0; i < mod.fnCount; i += 1) {
    let f = mod.getFunc(i);
    if (f.linkage == LINK_IMPORT) continue;
    if (f.cc == CC_KERNEL) return i;
    if (firstExp < 0 && f.linkage == LINK_EXPORT) firstExp = i;
    if (firstDef < 0) firstDef = i;
  }
  if (firstExp >= 0) return firstExp;
  return firstDef;
}

class SpvMirEmitter {
  mod: MirModule;
  fn: MirFunc;
  nextId: i32;

  capBuf: ByteBuffer;
  extBuf: ByteBuffer;
  epBuf: ByteBuffer;
  decBuf: ByteBuffer;
  typeBuf: ByteBuffer;
  varBuf: ByteBuffer;
  fnBuf: ByteBuffer;

  // Core type IDs
  tVoid: i32;
  tBool: i32;
  tI32: i32;
  tU32: i32;
  tF32: i32;
  tVec3U32: i32;
  tVec4U32: i32;
  tFnVoid: i32;
  tPtrFnBool: i32;
  tPtrFnI32: i32;
  tPtrFnU32: i32;
  tPtrFnF32: i32;
  tPtrInputVec3U32: i32;
  tPtrInputU32: i32;
  tPtrWgF32: i32;
  tPtrSbI32: i32;
  tPtrSbU32: i32;
  tPtrSbF32: i32;
  tPtrUniI32: i32;
  tPtrUniU32: i32;
  tPtrUniF32: i32;
  idGlslExt: i32;

  // Constant cache (kind: 0=i32, 1=u32, 2=f32bits)
  cCount: i32;
  cCap: i32;
  cKind: i32*;
  cVal: i32*;
  cId: i32*;
  cTrue: i32;
  cFalse: i32;

  // Builtin Input var IDs
  idGidVar: i32;
  idWgIdVar: i32;
  idLidVar: i32;
  idSgIdVar: i32;
  idWgArrVar: i32;

  // Storage buffer bindings
  bufCount: i32;
  bufVarId: i32*;
  bufElemKind: i32*; // 0=i32, 1=u32, 2=f32
  bufIdxByParam: i32*;
  ptrBufMap: i32*;
  ptrIdxMap: i32*;

  // Uniform params struct
  uniCount: i32;
  uniVarId: i32;
  uniIdxByParam: i32*;

  // Value/slot Function OpVariable IDs
  valVar: i32*;
  slotVar: i32*;
  slotPromoted: i32*;
  pcVar: i32;
  pCopyVars: i32*; // [bk*maxArgs + i], bk: 0=bool,1=i32,2=u32,3=f32
  maxEdgeArgs: i32;

  constructor(mod: MirModule, fn: MirFunc) {
    this.mod = mod;
    this.fn = fn;
    this.nextId = 1;
    this.capBuf = new ByteBuffer(64);
    this.extBuf = new ByteBuffer(64);
    this.epBuf = new ByteBuffer(128);
    this.decBuf = new ByteBuffer(512);
    this.typeBuf = new ByteBuffer(1024);
    this.varBuf = new ByteBuffer(256);
    this.fnBuf = new ByteBuffer(4096);

    this.tVoid = 0; this.tBool = 0; this.tI32 = 0; this.tU32 = 0; this.tF32 = 0;
    this.tVec3U32 = 0; this.tVec4U32 = 0; this.tFnVoid = 0;
    this.tPtrFnBool = 0; this.tPtrFnI32 = 0; this.tPtrFnU32 = 0; this.tPtrFnF32 = 0;
    this.tPtrInputVec3U32 = 0; this.tPtrInputU32 = 0; this.tPtrWgF32 = 0;
    this.tPtrSbI32 = 0; this.tPtrSbU32 = 0; this.tPtrSbF32 = 0;
    this.tPtrUniI32 = 0; this.tPtrUniU32 = 0; this.tPtrUniF32 = 0;
    this.idGlslExt = 0;

    this.cCount = 0;
    this.cCap = 64;
    this.cKind = alloc(64 * 4) as i32*;
    this.cVal = alloc(64 * 4) as i32*;
    this.cId = alloc(64 * 4) as i32*;
    this.cTrue = 0;
    this.cFalse = 0;

    this.idGidVar = 0; this.idWgIdVar = 0; this.idLidVar = 0; this.idSgIdVar = 0;
    this.idWgArrVar = 0;

    let pc = fn.paramCount + 1;
    let vc = fn.valCount + 1;
    this.bufCount = 0;
    this.bufVarId = alloc((pc as usize) * 4) as i32*;
    this.bufElemKind = alloc((pc as usize) * 4) as i32*;
    this.bufIdxByParam = alloc((pc as usize) * 4) as i32*;
    this.uniCount = 0;
    this.uniVarId = 0;
    this.uniIdxByParam = alloc((pc as usize) * 4) as i32*;
    for (let i = 0; i < pc; i += 1) {
      this.bufVarId[i] = 0;
      this.bufElemKind[i] = 0;
      this.bufIdxByParam[i] = -1;
      this.uniIdxByParam[i] = -1;
    }

    this.ptrBufMap = alloc((vc as usize) * 4) as i32*;
    this.ptrIdxMap = alloc((vc as usize) * 4) as i32*;
    this.valVar = alloc((vc as usize) * 4) as i32*;
    this.slotVar = alloc((vc as usize) * 4) as i32*;
    this.slotPromoted = alloc((vc as usize) * 4) as i32*;
    for (let i = 0; i < vc; i += 1) {
      this.ptrBufMap[i] = -1;
      this.ptrIdxMap[i] = -1;
      this.valVar[i] = 0;
      this.slotVar[i] = 0;
      this.slotPromoted[i] = 0;
    }
    this.pcVar = 0;
    this.pCopyVars = 0 as i32*;
    this.maxEdgeArgs = 0;
  }

  private id(): i32 {
    let r = this.nextId;
    this.nextId = r + 1;
    return r;
  }

  private typeKindCode(ty: i32): i32 {
    // 0=bool, 1=i32, 2=u32, 3=f32
    if (ty <= 0 || ty >= this.mod.tyCount) return 1;
    let k = this.mod.tyKind[ty];
    if (k == MIR_TY_BOOL) return 0;
    if (k == MIR_TY_F32 || k == MIR_TY_F64) return 3;
    if (k == MIR_TY_INT && this.mod.tyLenOrRank[ty] == 0) return 2;
    return 1;
  }

  private spvTypeOf(ty: i32): i32 {
    let kc = this.typeKindCode(ty);
    if (kc == 0) return this.tBool;
    if (kc == 2) return this.tU32;
    if (kc == 3) return this.tF32;
    return this.tI32;
  }

  private spvFnPtrTypeOf(ty: i32): i32 {
    let kc = this.typeKindCode(ty);
    if (kc == 0) return this.tPtrFnBool;
    if (kc == 2) return this.tPtrFnU32;
    if (kc == 3) return this.tPtrFnF32;
    return this.tPtrFnI32;
  }

  private getConst(kind: i32, val: i32): i32 {
    for (let i = 0; i < this.cCount; i += 1) {
      if (this.cKind[i] == kind && this.cVal[i] == val) return this.cId[i];
    }
    if (this.cCount >= this.cCap) {
      let nc = this.cCap * 2;
      let nk = alloc((nc as usize) * 4) as i32*;
      let nv = alloc((nc as usize) * 4) as i32*;
      let ni = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.cCount; i += 1) {
        nk[i] = this.cKind[i]; nv[i] = this.cVal[i]; ni[i] = this.cId[i];
      }
      this.cKind = nk; this.cVal = nv; this.cId = ni; this.cCap = nc;
    }
    let cid = this.id();
    let tid = this.tI32 if kind == 0 else (this.tU32 if kind == 1 else this.tF32);
    wOp(this.typeBuf, 43, 4); // OpConstant
    w32(this.typeBuf, tid);
    w32(this.typeBuf, cid);
    w32(this.typeBuf, val);
    this.cKind[this.cCount] = kind;
    this.cVal[this.cCount] = val;
    this.cId[this.cCount] = cid;
    this.cCount += 1;
    return cid;
  }

  private cI32(v: i32): i32 { return this.getConst(0, v); }
  private cU32(v: i32): i32 { return this.getConst(1, v); }
  private cF32Word(bits: i32): i32 { return this.getConst(2, bits); }

  private emitZeroVal(ty: i32): i32 {
    let kc = this.typeKindCode(ty);
    if (kc == 0) return this.cFalse;
    if (kc == 2) return this.cU32(0);
    if (kc == 3) return this.cF32Word(0);
    return this.cI32(0);
  }

  private emitLoad(val: i32): i32 {
    let ty = this.fn.valTy[val];
    let st = this.spvTypeOf(ty);
    let r = this.id();
    wOp(this.fnBuf, 61, 4); // OpLoad
    w32(this.fnBuf, st);
    w32(this.fnBuf, r);
    w32(this.fnBuf, this.valVar[val]);
    return r;
  }

  private emitLoadAs(val: i32, wantKind: i32): i32 {
    let gotKind = this.typeKindCode(this.fn.valTy[val]);
    let lv = this.emitLoad(val);
    if (gotKind == wantKind) return lv;
    if (gotKind == 1 && wantKind == 2) {
      let bc = this.id();
      wOp(this.fnBuf, 124, 4); w32(this.fnBuf, this.tU32); w32(this.fnBuf, bc); w32(this.fnBuf, lv); // OpBitcast
      return bc;
    }
    if (gotKind == 2 && wantKind == 1) {
      let bc = this.id();
      wOp(this.fnBuf, 124, 4); w32(this.fnBuf, this.tI32); w32(this.fnBuf, bc); w32(this.fnBuf, lv);
      return bc;
    }
    return lv;
  }

  private emitStoreVal(dst: i32, resId: i32): void {
    if (dst < 0 || dst >= this.fn.valCount || this.valVar[dst] == 0) return;
    wOp(this.fnBuf, 62, 3); // OpStore
    w32(this.fnBuf, this.valVar[dst]);
    w32(this.fnBuf, resId);
  }

  private emitEdgeCopies(targetBlk: i32, argStart: i32, argCount: i32): void {
    let fn = this.fn;
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    if (n == 1) {
      let lv = this.emitLoad(fn.argPool[argStart]);
      this.emitStoreVal(fn.argPool[pStart], lv);
      return;
    }
    for (let i = 0; i < n; i += 1) {
      let src = fn.argPool[argStart + i];
      let dst = fn.argPool[pStart + i];
      let bk = this.typeKindCode(fn.valTy[dst]);
      let tv = this.pCopyVars[bk * this.maxEdgeArgs + i];
      let lv = this.emitLoad(src);
      wOp(this.fnBuf, 62, 3); w32(this.fnBuf, tv); w32(this.fnBuf, lv);
    }
    for (let i = 0; i < n; i += 1) {
      let dst = fn.argPool[pStart + i];
      let bk = this.typeKindCode(fn.valTy[dst]);
      let tv = this.pCopyVars[bk * this.maxEdgeArgs + i];
      let st = this.spvTypeOf(fn.valTy[dst]);
      let r = this.id();
      wOp(this.fnBuf, 61, 4); w32(this.fnBuf, st); w32(this.fnBuf, r); w32(this.fnBuf, tv);
      this.emitStoreVal(dst, r);
    }
  }

  private emitInst(ii: i32): void {
    let mod = this.mod;
    let fn = this.fn;
    let b = this.fnBuf;
    let op = fn.instOp[ii] as i32;
    let ty = fn.instTy[ii];
    let dst = fn.instDstVal[ii];
    let ex = fn.instExtra[ii];
    let imm = fn.instImm64[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ast = fn.instArgStart[ii];
    let hasDst = dst >= 0 && dst < fn.valCount && this.valVar[dst] != 0;
    let dKind = this.typeKindCode(ty);
    let dType = this.spvTypeOf(ty);

    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_STACK_SLOT: {
        return;
      }
      case MIR_OP_STACK_LOAD: {
        let sl = fn.argPool[ast];
        if (hasDst && sl >= 0 && sl < fn.valCount && this.slotPromoted[sl] == 1 && this.slotVar[sl] != 0) {
          let r = this.id();
          wOp(b, 61, 4); w32(b, dType); w32(b, r); w32(b, this.slotVar[sl]);
          this.emitStoreVal(dst, r);
        }
        return;
      }
      case MIR_OP_STACK_STORE: {
        let sl = fn.argPool[ast];
        if (sl >= 0 && sl < fn.valCount && this.slotPromoted[sl] == 1 && this.slotVar[sl] != 0) {
          let lv = this.emitLoad(fn.argPool[ast + 1]);
          wOp(b, 62, 3); w32(b, this.slotVar[sl]); w32(b, lv);
        }
        return;
      }
      case MIR_OP_CONST_INT: {
        if (!hasDst) return;
        let cv = this.cU32(imm as i32) if dKind == 2 else this.cI32(imm as i32);
        this.emitStoreVal(dst, cv);
        return;
      }
      case MIR_OP_CONST_FLOAT: {
        if (!hasDst) return;
        let cv = this.cF32Word(f64BitsToF32Word(imm));
        this.emitStoreVal(dst, cv);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        if (!hasDst) return;
        this.emitStoreVal(dst, this.cTrue if imm != (0 as i64) else this.cFalse);
        return;
      }
      case MIR_OP_CONST_NULL: {
        if (!hasDst) return;
        this.emitStoreVal(dst, this.cI32(0));
        return;
      }
      case MIR_OP_COPY: {
        if (!hasDst || ac < 1) return;
        this.emitStoreVal(dst, this.emitLoadAs(fn.argPool[ast], dKind));
        return;
      }
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT: {
        if (!hasDst || ac < 3) return;
        let condId = this.emitLoad(fn.argPool[ast]);
        let tv = this.emitLoadAs(fn.argPool[ast + 1], dKind);
        let fv = this.emitLoadAs(fn.argPool[ast + 2], dKind);
        let r = this.id();
        wOp(b, 169, 6); w32(b, dType); w32(b, r); w32(b, condId); w32(b, tv); w32(b, fv); // OpSelect
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_INDEX_ADDR: {
        if (ac >= 2 && dst >= 0 && dst < fn.valCount) {
          let base = fn.argPool[ast];
          if (base >= 0 && base < fn.valCount && this.ptrBufMap[base] >= 0) {
            this.ptrBufMap[dst] = this.ptrBufMap[base];
            this.ptrIdxMap[dst] = fn.argPool[ast + 1];
          }
        }
        return;
      }
      case MIR_OP_LOAD:
      case MIR_OP_ND_LOAD: {
        if (!hasDst || ac < 1) return;
        let ptrV = fn.argPool[ast];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          this.emitStoreVal(dst, this.emitZeroVal(ty));
          return;
        }
        let ek = this.bufElemKind[bIdx];
        let eType = this.tF32 if ek == 2 else (this.tU32 if ek == 1 else this.tI32);
        let ePtrType = this.tPtrSbF32 if ek == 2 else (this.tPtrSbU32 if ek == 1 else this.tPtrSbI32);
        let idxId = this.emitLoadAs(iVal, 1) if iVal >= 0 else this.cI32(0);
        let acId = this.id();
        wOp(b, 65, 6); // OpAccessChain
        w32(b, ePtrType); w32(b, acId); w32(b, this.bufVarId[bIdx]); w32(b, this.cI32(0)); w32(b, idxId);
        let ldId = this.id();
        wOp(b, 61, 4); w32(b, eType); w32(b, ldId); w32(b, acId);
        let finalId = ldId;
        if (ek == 0 && dKind == 2) {
          finalId = this.id();
          wOp(b, 124, 4); w32(b, this.tU32); w32(b, finalId); w32(b, ldId);
        } else if (ek == 1 && dKind == 1) {
          finalId = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, finalId); w32(b, ldId);
        }
        this.emitStoreVal(dst, finalId);
        return;
      }
      case MIR_OP_STORE:
      case MIR_OP_ND_STORE: {
        if (ac < 2) return;
        let ptrV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) return;
        let ek = this.bufElemKind[bIdx];
        let wantKind = 3 if ek == 2 else (2 if ek == 1 else 1);
        let ePtrType = this.tPtrSbF32 if ek == 2 else (this.tPtrSbU32 if ek == 1 else this.tPtrSbI32);
        let idxId = this.emitLoadAs(iVal, 1) if iVal >= 0 else this.cI32(0);
        let acId = this.id();
        wOp(b, 65, 6); // OpAccessChain
        w32(b, ePtrType); w32(b, acId); w32(b, this.bufVarId[bIdx]); w32(b, this.cI32(0)); w32(b, idxId);
        let vId = this.emitLoadAs(valV, wantKind);
        wOp(b, 62, 3); w32(b, acId); w32(b, vId);
        return;
      }
      case MIR_OP_ADD:
      case MIR_OP_SUB:
      case MIR_OP_MUL:
      case MIR_OP_SDIV:
      case MIR_OP_UDIV:
      case MIR_OP_SREM:
      case MIR_OP_UREM:
      case MIR_OP_AND:
      case MIR_OP_OR:
      case MIR_OP_XOR:
      case MIR_OP_SHL:
      case MIR_OP_ASHR:
      case MIR_OP_LSHR: {
        if (!hasDst || ac < 2) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], dKind);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], dKind);
        let sop = 128; // OpIAdd
        if (op == MIR_OP_SUB) sop = 130; // OpISub
        else if (op == MIR_OP_MUL) sop = 132; // OpIMul
        else if (op == MIR_OP_SDIV) sop = 135; // OpSDiv
        else if (op == MIR_OP_UDIV) sop = 134; // OpUDiv
        else if (op == MIR_OP_SREM) sop = 138; // OpSRem
        else if (op == MIR_OP_UREM) sop = 137; // OpUMod
        else if (op == MIR_OP_AND) sop = 199; // OpBitwiseAnd
        else if (op == MIR_OP_OR) sop = 197; // OpBitwiseOr
        else if (op == MIR_OP_XOR) sop = 198; // OpBitwiseXor
        else if (op == MIR_OP_SHL) sop = 196; // OpShiftLeftLogical
        else if (op == MIR_OP_ASHR) sop = 195; // OpShiftRightArithmetic
        else if (op == MIR_OP_LSHR) sop = 194; // OpShiftRightLogical
        let r = this.id();
        wOp(b, sop, 5); w32(b, dType); w32(b, r); w32(b, a0); w32(b, a1);
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV:
      case MIR_OP_FREM: {
        if (!hasDst || ac < 2) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], 3);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], 3);
        let sop = 129; // OpFAdd
        if (op == MIR_OP_FSUB) sop = 131; // OpFSub
        else if (op == MIR_OP_FMUL) sop = 133; // OpFMul
        else if (op == MIR_OP_FDIV) sop = 136; // OpFDiv
        else if (op == MIR_OP_FREM) sop = 140; // OpFRem
        let r = this.id();
        wOp(b, sop, 5); w32(b, this.tF32); w32(b, r); w32(b, a0); w32(b, a1);
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_FMA: {
        if (!hasDst || ac < 3) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], 3);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], 3);
        let a2 = this.emitLoadAs(fn.argPool[ast + 2], 3);
        let r = this.id();
        wOp(b, 12, 8); // OpExtInst GLSL.std.450 Fma (50)
        w32(b, this.tF32); w32(b, r); w32(b, this.idGlslExt); w32(b, 50);
        w32(b, a0); w32(b, a1); w32(b, a2);
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_NEG: {
        if (!hasDst || ac < 1) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], dKind);
        let r = this.id();
        wOp(b, 126, 4); w32(b, dType); w32(b, r); w32(b, a0); // OpSNegate
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_FNEG: {
        if (!hasDst || ac < 1) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], 3);
        let r = this.id();
        wOp(b, 127, 4); w32(b, this.tF32); w32(b, r); w32(b, a0); // OpFNegate
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_BITNOT: {
        if (!hasDst || ac < 1) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], dKind);
        let r = this.id();
        wOp(b, 200, 4); w32(b, dType); w32(b, r); w32(b, a0); // OpNot
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_LNOT: {
        if (!hasDst || ac < 1) return;
        let a0 = this.emitLoad(fn.argPool[ast]);
        let r = this.id();
        wOp(b, 168, 4); w32(b, this.tBool); w32(b, r); w32(b, a0); // OpLogicalNot
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_ICMP: {
        if (!hasDst || ac < 2) return;
        let isU = ex >= MIR_CC_ULT && ex <= MIR_CC_UGE;
        let wk = 2 if isU else 1;
        let a0 = this.emitLoadAs(fn.argPool[ast], wk);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], wk);
        let sop = 170; // OpIEqual
        if (ex == MIR_CC_NE) sop = 171; // OpINotEqual
        else if (ex == MIR_CC_SLT) sop = 177; // OpSLessThan
        else if (ex == MIR_CC_SLE) sop = 179; // OpSLessThanEqual
        else if (ex == MIR_CC_SGT) sop = 173; // OpSGreaterThan
        else if (ex == MIR_CC_SGE) sop = 175; // OpSGreaterThanEqual
        else if (ex == MIR_CC_ULT) sop = 176; // OpULessThan
        else if (ex == MIR_CC_ULE) sop = 178; // OpULessThanEqual
        else if (ex == MIR_CC_UGT) sop = 172; // OpUGreaterThan
        else if (ex == MIR_CC_UGE) sop = 174; // OpUGreaterThanEqual
        let r = this.id();
        wOp(b, sop, 5); w32(b, this.tBool); w32(b, r); w32(b, a0); w32(b, a1);
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_FCMP: {
        if (!hasDst || ac < 2) return;
        let a0 = this.emitLoadAs(fn.argPool[ast], 3);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], 3);
        let sop = 180; // OpFOrdEqual
        if (ex == MIR_CC_NE) sop = 183; // OpFUnordNotEqual
        else if (ex == MIR_CC_SLT || ex == MIR_CC_ULT) sop = 184; // OpFOrdLessThan
        else if (ex == MIR_CC_SLE || ex == MIR_CC_ULE) sop = 188; // OpFOrdLessThanEqual
        else if (ex == MIR_CC_SGT || ex == MIR_CC_UGT) sop = 186; // OpFOrdGreaterThan
        else if (ex == MIR_CC_SGE || ex == MIR_CC_UGE) sop = 190; // OpFOrdGreaterThanEqual
        let r = this.id();
        wOp(b, sop, 5); w32(b, this.tBool); w32(b, r); w32(b, a0); w32(b, a1);
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_CAST: {
        if (!hasDst || ac < 1) return;
        let srcV = fn.argPool[ast];
        let sKind = this.typeKindCode(fn.valTy[srcV]);
        let sv = this.emitLoad(srcV);
        if (sKind == dKind) {
          this.emitStoreVal(dst, sv);
          return;
        }
        let r = this.id();
        if (ex == CAST_BITCAST || (sKind == 1 && dKind == 2) || (sKind == 2 && dKind == 1)) {
          wOp(b, 124, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpBitcast
        } else if (ex == CAST_SITOFP || (sKind == 1 && dKind == 3)) {
          wOp(b, 112, 4); w32(b, this.tF32); w32(b, r); w32(b, sv); // OpConvertSToF
        } else if (ex == CAST_UITOFP || (sKind == 2 && dKind == 3)) {
          wOp(b, 111, 4); w32(b, this.tF32); w32(b, r); w32(b, sv); // OpConvertUToF
        } else if (ex == CAST_FPTOSI || (sKind == 3 && dKind == 1)) {
          wOp(b, 110, 4); w32(b, this.tI32); w32(b, r); w32(b, sv); // OpConvertFToS
        } else if (ex == CAST_FPTOUI || (sKind == 3 && dKind == 2)) {
          wOp(b, 109, 4); w32(b, this.tU32); w32(b, r); w32(b, sv); // OpConvertFToU
        } else if (sKind == 0 && (dKind == 1 || dKind == 2)) {
          let one = this.cU32(1) if dKind == 2 else this.cI32(1);
          let zero = this.cU32(0) if dKind == 2 else this.cI32(0);
          wOp(b, 169, 6); w32(b, dType); w32(b, r); w32(b, sv); w32(b, one); w32(b, zero);
        } else if (dKind == 0 && (sKind == 1 || sKind == 2)) {
          let zero = this.cU32(0) if sKind == 2 else this.cI32(0);
          wOp(b, 171, 5); w32(b, this.tBool); w32(b, r); w32(b, sv); w32(b, zero);
        } else {
          this.emitStoreVal(dst, this.emitZeroVal(ty));
          return;
        }
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_BARRIER: {
        // OpControlBarrier(Workgroup=2, Workgroup=2, AcquireRelease|WorkgroupMemory = 0x108)
        wOp(b, 224, 4);
        w32(b, this.cU32(2));
        w32(b, this.cU32(2));
        w32(b, this.cU32(0x108));
        return;
      }
      case MIR_OP_SUBGROUP_OP: {
        if (!hasDst) return;
        let sgScope = this.cU32(3); // Subgroup
        if (ex == SG_REDUCE_ADD_F32 && ac >= 1) {
          let v = this.emitLoadAs(fn.argPool[ast], 3);
          let r = this.id();
          wOp(b, 350, 6); w32(b, this.tF32); w32(b, r); w32(b, sgScope); w32(b, 0); w32(b, v); // OpGroupNonUniformFAdd Reduce
          this.emitStoreVal(dst, r);
        } else if (ex == SG_REDUCE_MIN_F32 && ac >= 1) {
          let v = this.emitLoadAs(fn.argPool[ast], 3);
          let r = this.id();
          wOp(b, 354, 6); w32(b, this.tF32); w32(b, r); w32(b, sgScope); w32(b, 0); w32(b, v); // OpGroupNonUniformFMin Reduce
          this.emitStoreVal(dst, r);
        } else if (ex == SG_REDUCE_MAX_F32 && ac >= 1) {
          let v = this.emitLoadAs(fn.argPool[ast], 3);
          let r = this.id();
          wOp(b, 357, 6); w32(b, this.tF32); w32(b, r); w32(b, sgScope); w32(b, 0); w32(b, v); // OpGroupNonUniformFMax Reduce
          this.emitStoreVal(dst, r);
        } else if (ex == SG_SHUFFLE_F32 && ac >= 2) {
          let v = this.emitLoadAs(fn.argPool[ast], 3);
          let lane = this.emitLoadAs(fn.argPool[ast + 1], 2);
          let r = this.id();
          wOp(b, 345, 6); w32(b, this.tF32); w32(b, r); w32(b, sgScope); w32(b, v); w32(b, lane); // OpGroupNonUniformShuffle
          this.emitStoreVal(dst, r);
        } else if (ex == SG_BALLOT && ac >= 1) {
          let p0 = fn.argPool[ast];
          let predId = this.emitLoad(p0);
          if (this.typeKindCode(fn.valTy[p0]) != 0) {
            let cmp = this.id();
            wOp(b, 171, 5); w32(b, this.tBool); w32(b, cmp); w32(b, predId); w32(b, this.cI32(0));
            predId = cmp;
          }
          let vecRes = this.id();
          wOp(b, 339, 5); w32(b, this.tVec4U32); w32(b, vecRes); w32(b, sgScope); w32(b, predId); // OpGroupNonUniformBallot
          let u0 = this.id();
          wOp(b, 81, 5); w32(b, this.tU32); w32(b, u0); w32(b, vecRes); w32(b, 0); // OpCompositeExtract 0
          let i0 = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, i0); w32(b, u0);
          this.emitStoreVal(dst, i0);
        } else {
          this.emitStoreVal(dst, this.emitZeroVal(ty));
        }
        return;
      }
      case MIR_OP_BUILTIN: {
        if (ex == BUILTIN_WORKGROUP_STORE_F32 && ac >= 2) {
          let idxId = this.emitLoadAs(fn.argPool[ast], 1);
          let valId = this.emitLoadAs(fn.argPool[ast + 1], 3);
          let acId = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrWgF32); w32(b, acId); w32(b, this.idWgArrVar); w32(b, idxId);
          wOp(b, 62, 3); w32(b, acId); w32(b, valId);
          return;
        }
        if (!hasDst) return;
        if (ex == BUILTIN_THREAD_ID_X || ex == BUILTIN_THREAD_ID_Y || ex == BUILTIN_THREAD_ID_Z) {
          let comp = 0 if ex == BUILTIN_THREAD_ID_X else (1 if ex == BUILTIN_THREAD_ID_Y else 2);
          let ptrEl = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrInputU32); w32(b, ptrEl); w32(b, this.idGidVar); w32(b, this.cI32(comp));
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, ptrEl);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_WORKGROUP_ID_X || ex == BUILTIN_LOCAL_ID_X) {
          let srcVar = this.idWgIdVar if ex == BUILTIN_WORKGROUP_ID_X else this.idLidVar;
          let ptrEl = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrInputU32); w32(b, ptrEl); w32(b, srcVar); w32(b, this.cI32(0));
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, ptrEl);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_SUBGROUP_ID) {
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, this.idSgIdVar);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_WORKGROUP_LOAD_F32 && ac >= 1) {
          let idxId = this.emitLoadAs(fn.argPool[ast], 1);
          let acId = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrWgF32); w32(b, acId); w32(b, this.idWgArrVar); w32(b, idxId);
          let fv = this.id();
          wOp(b, 61, 4); w32(b, this.tF32); w32(b, fv); w32(b, acId);
          this.emitStoreVal(dst, fv);
        } else {
          this.emitStoreVal(dst, this.emitZeroVal(ty));
        }
        return;
      }
      default: {
        if (hasDst) this.emitStoreVal(dst, this.emitZeroVal(ty));
        return;
      }
    }
  }

  emit(): ByteBuffer {
    let mod = this.mod;
    let fn = this.fn;
    let vc = fn.valCount;
    let wgX = fn.wgSizeX if fn.wgSizeX > 0 else 64;
    let wgY = fn.wgSizeY if fn.wgSizeY > 0 else 1;
    let wgZ = fn.wgSizeZ if fn.wgSizeZ > 0 else 1;

    // 1. Feature & promoted-slot scan.
    let usesGid = false;
    let usesWgId = false;
    let usesLid = false;
    let usesSgId = false;
    let usesSgArith = false;
    let usesSgShuffle = false;
    let usesSgBallot = false;
    let usesWgMem = false;
    let maxEdge = 0;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      if (fn.blkArg0Count[bi] > maxEdge) maxEdge = fn.blkArg0Count[bi];
      if (fn.blkArg1Count[bi] > maxEdge) maxEdge = fn.blkArg1Count[bi];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_SUBGROUP_OP) {
          let sub = fn.instExtra[ii];
          if (sub == SG_REDUCE_ADD_F32 || sub == SG_REDUCE_MIN_F32 || sub == SG_REDUCE_MAX_F32) usesSgArith = true;
          else if (sub == SG_SHUFFLE_F32) usesSgShuffle = true;
          else if (sub == SG_BALLOT) usesSgBallot = true;
        } else if (op == MIR_OP_BUILTIN) {
          let bid = fn.instExtra[ii];
          if (bid == BUILTIN_THREAD_ID_X || bid == BUILTIN_THREAD_ID_Y || bid == BUILTIN_THREAD_ID_Z) usesGid = true;
          else if (bid == BUILTIN_WORKGROUP_ID_X) usesWgId = true;
          else if (bid == BUILTIN_LOCAL_ID_X) usesLid = true;
          else if (bid == BUILTIN_SUBGROUP_ID) usesSgId = true;
          else if (bid == BUILTIN_WORKGROUP_LOAD_F32 || bid == BUILTIN_WORKGROUP_STORE_F32) usesWgMem = true;
        } else if (op == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) this.slotPromoted[dst] = 1;
        }
        ii = fn.instNext[ii];
      }
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let ac = fn.instArgCount[ii] as i32;
        let ast = fn.instArgStart[ii];
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[ast + k];
          if (av >= 0 && av < vc && this.slotPromoted[av] == 1) {
            let ok = !instIsVolatile(fn.instFlags[ii] as i32) && ((op == MIR_OP_STACK_LOAD && k == 0) || (op == MIR_OP_STACK_STORE && k == 0));
            if (!ok) this.slotPromoted[av] = 0;
          }
        }
        ii = fn.instNext[ii];
      }
    }
    this.maxEdgeArgs = maxEdge;
    let usesSubgroup = usesSgId || usesSgArith || usesSgShuffle || usesSgBallot;

    // 2. Capabilities & ExtInstImport
    wOp(this.capBuf, 17, 2); w32(this.capBuf, 1); // OpCapability Shader
    if (usesSubgroup) {
      wOp(this.capBuf, 17, 2); w32(this.capBuf, 61); // GroupNonUniform
      if (usesSgArith) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 63); } // GroupNonUniformArithmetic
      if (usesSgBallot) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 64); } // GroupNonUniformBallot
      if (usesSgShuffle) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 65); } // GroupNonUniformShuffle
    }
    this.idGlslExt = this.id();
    let glslLen = 12; // "GLSL.std.450"
    wOp(this.extBuf, 11, 2 + strWordCount(glslLen));
    w32(this.extBuf, this.idGlslExt);
    wStrWords(this.extBuf, "GLSL.std.450" as usize, glslLen);

    // 3. Core Types
    this.tVoid = this.id(); wOp(this.typeBuf, 19, 2); w32(this.typeBuf, this.tVoid);
    this.tBool = this.id(); wOp(this.typeBuf, 20, 2); w32(this.typeBuf, this.tBool);
    this.tI32 = this.id(); wOp(this.typeBuf, 21, 4); w32(this.typeBuf, this.tI32); w32(this.typeBuf, 32); w32(this.typeBuf, 1);
    this.tU32 = this.id(); wOp(this.typeBuf, 21, 4); w32(this.typeBuf, this.tU32); w32(this.typeBuf, 32); w32(this.typeBuf, 0);
    this.tF32 = this.id(); wOp(this.typeBuf, 22, 3); w32(this.typeBuf, this.tF32); w32(this.typeBuf, 32);
    this.tFnVoid = this.id(); wOp(this.typeBuf, 33, 3); w32(this.typeBuf, this.tFnVoid); w32(this.typeBuf, this.tVoid);

    this.tPtrFnBool = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnBool); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tBool);
    this.tPtrFnI32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnI32); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tI32);
    this.tPtrFnU32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnU32); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tU32);
    this.tPtrFnF32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnF32); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tF32);

    this.cTrue = this.id(); wOp(this.typeBuf, 41, 3); w32(this.typeBuf, this.tBool); w32(this.typeBuf, this.cTrue);
    this.cFalse = this.id(); wOp(this.typeBuf, 42, 3); w32(this.typeBuf, this.tBool); w32(this.typeBuf, this.cFalse);

    if (usesSgBallot) {
      this.tVec4U32 = this.id();
      wOp(this.typeBuf, 23, 4); w32(this.typeBuf, this.tVec4U32); w32(this.typeBuf, this.tU32); w32(this.typeBuf, 4);
    }

    // 4. Builtin Input Variables (only those actually used!)
    let mainId = this.id();
    let ifaceIds = alloc(8 * 4) as i32*;
    let ifaceCount = 0;

    if (usesGid || usesWgId || usesLid) {
      this.tVec3U32 = this.id();
      wOp(this.typeBuf, 23, 4); w32(this.typeBuf, this.tVec3U32); w32(this.typeBuf, this.tU32); w32(this.typeBuf, 3);
      this.tPtrInputVec3U32 = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrInputVec3U32); w32(this.typeBuf, SC_INPUT); w32(this.typeBuf, this.tVec3U32);
      this.tPtrInputU32 = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrInputU32); w32(this.typeBuf, SC_INPUT); w32(this.typeBuf, this.tU32);
    }
    if (usesGid) {
      this.idGidVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idGidVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idGidVar); w32(this.decBuf, 11); w32(this.decBuf, 28); // BuiltIn GlobalInvocationId
      ifaceIds[ifaceCount] = this.idGidVar; ifaceCount += 1;
    }
    if (usesWgId) {
      this.idWgIdVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idWgIdVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idWgIdVar); w32(this.decBuf, 11); w32(this.decBuf, 26); // BuiltIn WorkgroupId
      ifaceIds[ifaceCount] = this.idWgIdVar; ifaceCount += 1;
    }
    if (usesLid) {
      this.idLidVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idLidVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idLidVar); w32(this.decBuf, 11); w32(this.decBuf, 27); // BuiltIn LocalInvocationId
      ifaceIds[ifaceCount] = this.idLidVar; ifaceCount += 1;
    }
    if (usesSgId) {
      if (this.tPtrInputU32 == 0) {
        this.tPtrInputU32 = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrInputU32); w32(this.typeBuf, SC_INPUT); w32(this.typeBuf, this.tU32);
      }
      this.idSgIdVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputU32); w32(this.varBuf, this.idSgIdVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idSgIdVar); w32(this.decBuf, 11); w32(this.decBuf, 40); // BuiltIn SubgroupId
      ifaceIds[ifaceCount] = this.idSgIdVar; ifaceCount += 1;
    }

    // 5. StorageBuffer pointer params & Uniform scalar params
    let sbStructId = alloc(3 * 4) as i32*;
    let sbPtrStructId = alloc(3 * 4) as i32*;
    for (let k = 0; k < 3; k += 1) { sbStructId[k] = 0; sbPtrStructId[k] = 0; }

    let bindIdx = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let pTy = fn.valTy[pv];
      if (mod.tyKind[pTy] == MIR_TY_PTR) {
        let eTy = mod.tyElem[pTy];
        let ek = 0; // i32
        if (eTy >= 0 && eTy < mod.tyCount) {
          if (mod.tyKind[eTy] == MIR_TY_F32 || mod.tyKind[eTy] == MIR_TY_F64) ek = 2;
          else if (mod.tyKind[eTy] == MIR_TY_INT && mod.tyLenOrRank[eTy] == 0) ek = 1;
        }
        if (sbStructId[ek] == 0) {
          let elemSpvT = this.tF32 if ek == 2 else (this.tU32 if ek == 1 else this.tI32);
          let rArr = this.id();
          wOp(this.typeBuf, 29, 3); w32(this.typeBuf, rArr); w32(this.typeBuf, elemSpvT); // OpTypeRuntimeArray
          wOp(this.decBuf, 71, 4); w32(this.decBuf, rArr); w32(this.decBuf, 6); w32(this.decBuf, 4); // ArrayStride 4
          let sId = this.id();
          wOp(this.typeBuf, 30, 3); w32(this.typeBuf, sId); w32(this.typeBuf, rArr); // OpTypeStruct
          wOp(this.decBuf, 71, 3); w32(this.decBuf, sId); w32(this.decBuf, 2); // Block
          wOp(this.decBuf, 72, 5); w32(this.decBuf, sId); w32(this.decBuf, 0); w32(this.decBuf, 35); w32(this.decBuf, 0); // Offset 0
          let psId = this.id();
          wOp(this.typeBuf, 32, 4); w32(this.typeBuf, psId); w32(this.typeBuf, SC_STORAGE_BUFFER); w32(this.typeBuf, sId);
          let peId = this.id();
          wOp(this.typeBuf, 32, 4); w32(this.typeBuf, peId); w32(this.typeBuf, SC_STORAGE_BUFFER); w32(this.typeBuf, elemSpvT);
          sbStructId[ek] = sId;
          sbPtrStructId[ek] = psId;
          if (ek == 0) this.tPtrSbI32 = peId;
          else if (ek == 1) this.tPtrSbU32 = peId;
          else this.tPtrSbF32 = peId;
        }
        let vId = this.id();
        wOp(this.varBuf, 59, 4); w32(this.varBuf, sbPtrStructId[ek]); w32(this.varBuf, vId); w32(this.varBuf, SC_STORAGE_BUFFER);
        wOp(this.decBuf, 71, 4); w32(this.decBuf, vId); w32(this.decBuf, 34); w32(this.decBuf, 0); // DescriptorSet 0
        wOp(this.decBuf, 71, 4); w32(this.decBuf, vId); w32(this.decBuf, 33); w32(this.decBuf, bindIdx); // Binding
        this.bufVarId[this.bufCount] = vId;
        this.bufElemKind[this.bufCount] = ek;
        this.bufIdxByParam[p] = this.bufCount;
        this.ptrBufMap[pv] = this.bufCount;
        this.ptrIdxMap[pv] = -1;
        this.bufCount += 1;
        bindIdx += 1;
      } else {
        this.uniIdxByParam[p] = this.uniCount;
        this.uniCount += 1;
      }
    }

    if (this.uniCount > 0) {
      let uStruct = this.id();
      let needUniI = false; let needUniU = false; let needUniF = false;
      wOp(this.typeBuf, 30, 2 + this.uniCount); w32(this.typeBuf, uStruct);
      let mIdx = 0;
      for (let p = 0; p < fn.paramCount; p += 1) {
        if (this.uniIdxByParam[p] < 0) continue;
        let kc = this.typeKindCode(fn.valTy[fn.paramValStart + p]);
        if (kc == 3) { w32(this.typeBuf, this.tF32); needUniF = true; }
        else if (kc == 2 || kc == 0) { w32(this.typeBuf, this.tU32); needUniU = true; }
        else { w32(this.typeBuf, this.tI32); needUniI = true; }
        wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, mIdx * 4);
        mIdx += 1;
      }
      wOp(this.decBuf, 71, 3); w32(this.decBuf, uStruct); w32(this.decBuf, 2); // Block
      let uPtrS = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, uPtrS); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, uStruct);
      if (needUniI) { this.tPtrUniI32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniI32); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tI32); }
      if (needUniU) { this.tPtrUniU32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniU32); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tU32); }
      if (needUniF) { this.tPtrUniF32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniF32); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tF32); }
      this.uniVarId = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, uPtrS); w32(this.varBuf, this.uniVarId); w32(this.varBuf, SC_UNIFORM);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.uniVarId); w32(this.decBuf, 34); w32(this.decBuf, 0);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.uniVarId); w32(this.decBuf, 33); w32(this.decBuf, bindIdx);
    }

    if (usesWgMem) {
      let c256 = this.cU32(256);
      let wgArrT = this.id();
      wOp(this.typeBuf, 28, 4); w32(this.typeBuf, wgArrT); w32(this.typeBuf, this.tF32); w32(this.typeBuf, c256); // OpTypeArray
      let tPtrWgArr = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, tPtrWgArr); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, wgArrT);
      this.tPtrWgF32 = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrWgF32); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, this.tF32);
      this.idWgArrVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, tPtrWgArr); w32(this.varBuf, this.idWgArrVar); w32(this.varBuf, SC_WORKGROUP);
    }

    // 6. EntryPoint & ExecutionMode
    let epNamePtr = fn.namePtr if fn.nameLen > 0 else ("main" as usize);
    let epNameLen = fn.nameLen if fn.nameLen > 0 else 4;
    wOp(this.epBuf, 15, 3 + strWordCount(epNameLen) + ifaceCount);
    w32(this.epBuf, 5); // GLCompute
    w32(this.epBuf, mainId);
    wStrWords(this.epBuf, epNamePtr, epNameLen);
    for (let i = 0; i < ifaceCount; i += 1) w32(this.epBuf, ifaceIds[i]);
    wOp(this.epBuf, 16, 6); // OpExecutionMode LocalSize
    w32(this.epBuf, mainId); w32(this.epBuf, 17);
    w32(this.epBuf, wgX); w32(this.epBuf, wgY); w32(this.epBuf, wgZ);

    // 7. Function definition + entry OpVariable declarations
    let isSingle = fn.blkCount == 1 && (fn.blkTermOp[0] == TERM_RET || fn.blkTermOp[0] == TERM_UNREACHABLE);
    let entryLbl = this.id();
    wOp(this.fnBuf, 54, 5); w32(this.fnBuf, this.tVoid); w32(this.fnBuf, mainId); w32(this.fnBuf, 0); w32(this.fnBuf, this.tFnVoid);
    wOp(this.fnBuf, 248, 2); w32(this.fnBuf, entryLbl);

    // Allocate Function OpVariables for uniform params, block params, SSA values, and promoted slots.
    for (let p = 0; p < fn.paramCount; p += 1) {
      if (this.uniIdxByParam[p] < 0) continue;
      let pv = fn.paramValStart + p;
      let vid = this.id();
      wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(fn.valTy[pv])); w32(this.fnBuf, vid); w32(this.fnBuf, SC_FUNCTION);
      this.valVar[pv] = vid;
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let bps = fn.blkParamStart[bi];
      let bpc = fn.blkParamCount[bi];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < vc && this.valVar[pv] == 0 && fn.valTy[pv] != TY_MIR_VOID && mod.tyKind[fn.valTy[pv]] != MIR_TY_PTR) {
          let vid = this.id();
          wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(fn.valTy[pv])); w32(this.fnBuf, vid); w32(this.fnBuf, SC_FUNCTION);
          this.valVar[pv] = vid;
        }
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc) {
          if (this.slotPromoted[dst] == 1 && this.slotVar[dst] == 0) {
            let pTy = fn.valTy[dst];
            let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
            let sid = this.id();
            wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(eTy)); w32(this.fnBuf, sid); w32(this.fnBuf, SC_FUNCTION);
            this.slotVar[dst] = sid;
          } else if (
            this.valVar[dst] == 0 && op != MIR_OP_INDEX_ADDR && op != MIR_OP_STACK_SLOT &&
            fn.valTy[dst] != TY_MIR_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_PTR
          ) {
            let vid = this.id();
            wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(fn.valTy[dst])); w32(this.fnBuf, vid); w32(this.fnBuf, SC_FUNCTION);
            this.valVar[dst] = vid;
          }
        }
        ii = fn.instNext[ii];
      }
    }
    if (!isSingle && fn.blkCount > 0) {
      this.pcVar = this.id();
      wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.tPtrFnI32); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, SC_FUNCTION);
    }
    if (this.maxEdgeArgs > 1) {
      let totalPc = 4 * this.maxEdgeArgs;
      this.pCopyVars = alloc((totalPc as usize) * 4) as i32*;
      for (let bk = 0; bk < 4; bk += 1) {
        let pft = this.tPtrFnBool if bk == 0 else (this.tPtrFnI32 if bk == 1 else (this.tPtrFnU32 if bk == 2 else this.tPtrFnF32));
        for (let k = 0; k < this.maxEdgeArgs; k += 1) {
          let tid = this.id();
          wOp(this.fnBuf, 59, 4); w32(this.fnBuf, pft); w32(this.fnBuf, tid); w32(this.fnBuf, SC_FUNCTION);
          this.pCopyVars[bk * this.maxEdgeArgs + k] = tid;
        }
      }
    }

    // Load uniform scalar params into entry locals.
    for (let p = 0; p < fn.paramCount; p += 1) {
      let uidx = this.uniIdxByParam[p];
      if (uidx < 0) continue;
      let pv = fn.paramValStart + p;
      let kc = this.typeKindCode(fn.valTy[pv]);
      let uPtrT = this.tPtrUniF32 if kc == 3 else (this.tPtrUniU32 if (kc == 2 || kc == 0) else this.tPtrUniI32);
      let uElemT = this.tF32 if kc == 3 else (this.tU32 if (kc == 2 || kc == 0) else this.tI32);
      let acId = this.id();
      wOp(this.fnBuf, 65, 5); w32(this.fnBuf, uPtrT); w32(this.fnBuf, acId); w32(this.fnBuf, this.uniVarId); w32(this.fnBuf, this.cI32(uidx));
      let lv = this.id();
      wOp(this.fnBuf, 61, 4); w32(this.fnBuf, uElemT); w32(this.fnBuf, lv); w32(this.fnBuf, acId);
      if (kc == 0) {
        let bv = this.id();
        wOp(this.fnBuf, 171, 5); w32(this.fnBuf, this.tBool); w32(this.fnBuf, bv); w32(this.fnBuf, lv); w32(this.fnBuf, this.cU32(0));
        this.emitStoreVal(pv, bv);
      } else {
        this.emitStoreVal(pv, lv);
      }
    }

    // 8. Emit structured CFG.
    if (fn.blkCount == 0) {
      wOp(this.fnBuf, 253, 1); // OpReturn
    } else if (isSingle) {
      let ii = fn.blkFirstInst[0];
      while (ii >= 0) {
        this.emitInst(ii);
        ii = fn.instNext[ii];
      }
      wOp(this.fnBuf, 253, 1); // OpReturn
    } else {
      let loopHdr = this.id();
      let loopBody = this.id();
      let switchMerge = this.id();
      let loopCont = this.id();
      let loopExit = this.id();
      let switchDef = this.id();
      let bbLbls = alloc((fn.blkCount as usize) * 4) as i32*;
      for (let bi = 0; bi < fn.blkCount; bi += 1) bbLbls[bi] = this.id();

      wOp(this.fnBuf, 62, 3); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, this.cI32(0));
      wOp(this.fnBuf, 249, 2); w32(this.fnBuf, loopHdr);

      wOp(this.fnBuf, 248, 2); w32(this.fnBuf, loopHdr);
      wOp(this.fnBuf, 246, 4); w32(this.fnBuf, loopExit); w32(this.fnBuf, loopCont); w32(this.fnBuf, 0); // OpLoopMerge
      wOp(this.fnBuf, 249, 2); w32(this.fnBuf, loopBody);

      wOp(this.fnBuf, 248, 2); w32(this.fnBuf, loopBody);
      let pcVal = this.id();
      wOp(this.fnBuf, 61, 4); w32(this.fnBuf, this.tI32); w32(this.fnBuf, pcVal); w32(this.fnBuf, this.pcVar);
      wOp(this.fnBuf, 247, 3); w32(this.fnBuf, switchMerge); w32(this.fnBuf, 0); // OpSelectionMerge
      wOp(this.fnBuf, 251, 3 + fn.blkCount * 2); // OpSwitch
      w32(this.fnBuf, pcVal);
      w32(this.fnBuf, switchDef);
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        w32(this.fnBuf, bi);
        w32(this.fnBuf, bbLbls[bi]);
      }

      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        wOp(this.fnBuf, 248, 2); w32(this.fnBuf, bbLbls[bi]);
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          this.emitInst(ii);
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP) {
          this.emitEdgeCopies(fn.blkSucc0[bi], fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
          wOp(this.fnBuf, 62, 3); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, this.cI32(fn.blkSucc0[bi]));
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, switchMerge);
        } else if (top == TERM_BR) {
          let brT = this.id();
          let brF = this.id();
          let brMerge = this.id();
          let condId = this.emitLoad(fn.blkCondVal[bi]);
          wOp(this.fnBuf, 247, 3); w32(this.fnBuf, brMerge); w32(this.fnBuf, 0);
          wOp(this.fnBuf, 250, 4); w32(this.fnBuf, condId); w32(this.fnBuf, brT); w32(this.fnBuf, brF);

          wOp(this.fnBuf, 248, 2); w32(this.fnBuf, brT);
          this.emitEdgeCopies(fn.blkSucc0[bi], fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
          wOp(this.fnBuf, 62, 3); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, this.cI32(fn.blkSucc0[bi]));
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, brMerge);

          wOp(this.fnBuf, 248, 2); w32(this.fnBuf, brF);
          this.emitEdgeCopies(fn.blkSucc1[bi], fn.blkArg1Start[bi], fn.blkArg1Count[bi]);
          wOp(this.fnBuf, 62, 3); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, this.cI32(fn.blkSucc1[bi]));
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, brMerge);

          wOp(this.fnBuf, 248, 2); w32(this.fnBuf, brMerge);
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, switchMerge);
        } else if (top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          let swS = fn.blkSwitchStart[bi];
          let swC = fn.blkSwitchCount[bi];
          let swValId = this.emitLoadAs(cv, 1);
          let swMerge = this.id();
          let defLbl = this.id();
          let caseLbls = alloc((swC as usize) * 4) as i32*;
          for (let k = 0; k < swC; k += 1) caseLbls[k] = this.id();
          wOp(this.fnBuf, 247, 3); w32(this.fnBuf, swMerge); w32(this.fnBuf, 0);
          wOp(this.fnBuf, 251, 3 + swC * 2); w32(this.fnBuf, swValId); w32(this.fnBuf, defLbl);
          for (let k = 0; k < swC; k += 1) { w32(this.fnBuf, fn.switchVals[swS + k] as i32); w32(this.fnBuf, caseLbls[k]); }
          for (let k = 0; k < swC; k += 1) {
            wOp(this.fnBuf, 248, 2); w32(this.fnBuf, caseLbls[k]);
            wOp(this.fnBuf, 62, 3); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, this.cI32(fn.switchTargets[swS + k]));
            wOp(this.fnBuf, 249, 2); w32(this.fnBuf, swMerge);
          }
          wOp(this.fnBuf, 248, 2); w32(this.fnBuf, defLbl);
          wOp(this.fnBuf, 62, 3); w32(this.fnBuf, this.pcVar); w32(this.fnBuf, this.cI32(fn.blkSucc0[bi]));
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, swMerge);
          wOp(this.fnBuf, 248, 2); w32(this.fnBuf, swMerge);
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, switchMerge);
        } else {
          wOp(this.fnBuf, 249, 2); w32(this.fnBuf, loopExit);
        }
      }

      wOp(this.fnBuf, 248, 2); w32(this.fnBuf, switchDef);
      wOp(this.fnBuf, 249, 2); w32(this.fnBuf, loopExit);

      wOp(this.fnBuf, 248, 2); w32(this.fnBuf, switchMerge);
      wOp(this.fnBuf, 249, 2); w32(this.fnBuf, loopCont);

      wOp(this.fnBuf, 248, 2); w32(this.fnBuf, loopCont);
      wOp(this.fnBuf, 249, 2); w32(this.fnBuf, loopHdr);

      wOp(this.fnBuf, 248, 2); w32(this.fnBuf, loopExit);
      wOp(this.fnBuf, 253, 1); // OpReturn
    }
    wOp(this.fnBuf, 56, 1); // OpFunctionEnd

    // 9. Assemble final SPIR-V binary in strict specification section order.
    let out = new ByteBuffer(4096);
    w32(out, SPV_MAGIC);
    w32(out, SPV_VER_1_3);
    w32(out, SPV_GEN);
    w32(out, this.nextId); // bound
    w32(out, 0); // schema

    out.writeBytes(this.capBuf.data, this.capBuf.len);
    out.writeBytes(this.extBuf.data, this.extBuf.len);
    wOp(out, 14, 3); w32(out, 0); w32(out, 1); // OpMemoryModel Logical GLSL450
    out.writeBytes(this.epBuf.data, this.epBuf.len);
    out.writeBytes(this.decBuf.data, this.decBuf.len);
    out.writeBytes(this.typeBuf.data, this.typeBuf.len);
    out.writeBytes(this.varBuf.data, this.varBuf.len);
    out.writeBytes(this.fnBuf.data, this.fnBuf.len);
    let _keepSc = SC_UNIFORM_CONST;
    if (_keepSc < 0) return out;
    return out;
  }
}

export function emitSpirvMir(mod: MirModule): ByteBuffer {
  let kIdx = selectSpvKernel(mod);
  if (kIdx < 0) {
    let empty = new ByteBuffer(20);
    w32(empty, SPV_MAGIC);
    w32(empty, SPV_VER_1_3);
    w32(empty, SPV_GEN);
    w32(empty, 1);
    w32(empty, 0);
    return empty;
  }
  let em = new SpvMirEmitter(mod, mod.getFunc(kIdx));
  return em.emit();
}
