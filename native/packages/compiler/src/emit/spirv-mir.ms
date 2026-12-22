// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA MIR -> SPIR-V 1.3 (0x07230203) Compute Shader Emitter.
// Strictly validated against /usr/bin/spirv-val and --target-env vulkan1.2.
// Uses Vulkan 1.2 StorageBuffer+Block & Uniform+Block descriptors, deduplicated
// types/constants, and true structured CFG reconstruction (OpSelectionMerge /
// OpLoopMerge; no _pc loop-switch dispatcher).
// Fails loudly on unsupported types, ops, non-uniform barriers, or irreducible CFGs.
// Zero generics.
import { alloc } from "@modelscript/std/mem/arena";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { diagError, diagFlushStructured } from "../diag";
import {
  BUILTIN_ATOMIC_ADD,
  BUILTIN_ATOMIC_AND,
  BUILTIN_ATOMIC_MAX,
  BUILTIN_ATOMIC_MIN,
  BUILTIN_ATOMIC_OR,
  BUILTIN_ATOMIC_SUB,
  BUILTIN_ATOMIC_XCHG,
  BUILTIN_ATOMIC_XOR,
  BUILTIN_LOCAL_ID_X,
  BUILTIN_LOCAL_ID_Y,
  BUILTIN_LOCAL_ID_Z,
  BUILTIN_MIR_SP_RESTORE,
  BUILTIN_MIR_SP_SAVE,
  BUILTIN_NUM_WORKGROUPS_X,
  BUILTIN_NUM_WORKGROUPS_Y,
  BUILTIN_NUM_WORKGROUPS_Z,
  BUILTIN_SUBGROUP_ID,
  BUILTIN_SUBGROUP_INVOCATION_ID,
  BUILTIN_SUBGROUP_SIZE,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_WORKGROUP_ID_X,
  BUILTIN_WORKGROUP_ID_Y,
  BUILTIN_WORKGROUP_ID_Z,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
} from "../ir/types";
import { MirFunc, MirModule } from "../ir/mir";
import { mirAnalyzeUniformity } from "../passes/mir-opt/mir-uniformity";
import {
  GpuCfgInfo,
  GpuProgramInfo,
  analyzeGpuCfg,
  collectGpuProgram,
  computeGpuF64ConstOkMask,
  failGpuEmit,
  isGpuDeviceFnIdx,
  validateGpuTypesAndOpsEx,
} from "./wgsl-mir";
import {
  CAST_BITCAST,
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_FPTRUNC,
  CAST_INTTOPTR,
  CAST_PTRTOINT,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
  CC_KERNEL,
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
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_BARRIER,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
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
  MIR_OP_GLOBAL_LOAD,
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
  mirOpName,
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
  unsafe { let s = ptr as u8*;
  let i = 0;
  while (i < len) {
    let w = 0;
    for (let k = 0; k < 4; k += 1) {
      if (i + k < len) w = w | ((s[i + k] as i32) << (k * 8));
    }
    w32(b, w);
    i += 4;
  } }
  if ((len % 4) == 0) w32(b, 0);
}

function strWordCount(len: i32): i32 {
  return (len / 4) + 1;
}

function bitsToF64S(bits: i64): f64 {
  unsafe { let p = alloc(8) as i64*;
  p[0] = bits;
  return (p as f64*)[0]; }
}

function f64BitsToF32Word(bits: i64): i32 {
  let f: f32 = bitsToF64S(bits) as f32;
  unsafe { let p = alloc(4) as f32*;
  p[0] = f;
  return (p as i32*)[0]; }
}

const SPV_SHARED_BUF_BASE: i32 = 100000;

// Opt-in 64-bit SPIR-V capabilities (default false so existing fail-loud checks stay strict).
let gSpvEnableF64: bool = false;
let gSpvEnableI64: bool = false;

export function setSpirvEnableF64(enabled: bool): void {
  gSpvEnableF64 = enabled;
}

export function setSpirvEnableI64(enabled: bool): void {
  gSpvEnableI64 = enabled;
}

export function getSpirvEnableF64(): bool {
  return gSpvEnableF64;
}

export function getSpirvEnableI64(): bool {
  return gSpvEnableI64;
}

class SpvMirEmitter {
  mod: MirModule;
  prog: GpuProgramInfo;
  fn: MirFunc;
  cfg: GpuCfgInfo;
  f64ConstOk: u8*;
  isDeviceFn: bool;
  nextId: i32;
  blkOpen: bool;
  depth: i32;
  emittedBlocks: i32*;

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
  tI64: i32;
  tU64: i32;
  tF64: i32;
  tVec3U32: i32;
  tVec4U32: i32;
  tFnVoid: i32;
  tPtrFnBool: i32;
  tPtrFnI32: i32;
  tPtrFnU32: i32;
  tPtrFnF32: i32;
  tPtrFnI64: i32;
  tPtrFnU64: i32;
  tPtrFnF64: i32;
  tPtrInputVec3U32: i32;
  tPtrInputU32: i32;
  tPtrWgF32: i32;
  tPtrWgI32: i32;
  tPtrWgU32: i32;
  tPtrSbI32: i32;
  tPtrSbU32: i32;
  tPtrSbF32: i32;
  tPtrSbI64: i32;
  tPtrSbU64: i32;
  tPtrSbF64: i32;
  tPtrUniI32: i32;
  tPtrUniU32: i32;
  tPtrUniF32: i32;
  tPtrUniI64: i32;
  tPtrUniU64: i32;
  tPtrUniF64: i32;
  idGlslExt: i32;

  // Constant cache (kind: 0=i32, 1=u32, 2=f32bits)
  cCount: i32;
  cCap: i32;
  cKind: i32*;
  cVal: i32*;
  cId: i32*;
  // 64-bit constant cache (kind: 4=i64, 5=u64, 6=f64bits)
  c64Count: i32;
  c64Cap: i32;
  c64Kind: i32*;
  c64Val: i64*;
  c64Id: i32*;
  cTrue: i32;
  cFalse: i32;

  // Builtin Input var IDs
  idGidVar: i32;
  idWgIdVar: i32;
  idLidVar: i32;
  idNumWgVar: i32;
  idSgIdVar: i32;
  idSgSizeVar: i32;
  idSgInvIdVar: i32;
  idWgArrVar: i32;

  // Typed @shared workgroup arrays
  sharedVarId: i32*;

  // @device helper function SPIR-V IDs
  devFnIdByModIdx: i32*;

  // Per-kernel storage buffer bindings
  bufCount: i32;
  bufVarId: i32*;
  bufElemKind: i32*; // 0=i32, 1=u32, 2=f32
  bufIdxByParam: i32*;
  ptrBufMap: i32*;
  ptrIdxMap: i32*;

  // Per-kernel uniform params struct
  uniCount: i32;
  uniVarId: i32;
  uniIdxByParam: i32*;

  // Value/slot Function OpVariable IDs
  valVar: i32*;
  slotVar: i32*;
  slotBufMap: i32*;
  slotPromoted: i32*;
  pCopyVars: i32*; // [bk*maxArgs + i], bk: 0=bool,1=i32,2=u32,3=f32
  maxEdgeArgs: i32;

  constructor(mod: MirModule, prog: GpuProgramInfo) {
    this.mod = mod;
    this.prog = prog;
    unsafe { this.fn = mod.getFunc(prog.kernelIds[0]); }
    this.cfg = new GpuCfgInfo(0);
    this.f64ConstOk = 0 as u8*;
    this.isDeviceFn = false;
    this.nextId = 1;
    this.blkOpen = false;
    this.depth = 0;
    this.emittedBlocks = 0 as i32*;
    this.capBuf = new ByteBuffer(64);
    this.extBuf = new ByteBuffer(64);
    this.epBuf = new ByteBuffer(256);
    this.decBuf = new ByteBuffer(1024);
    this.typeBuf = new ByteBuffer(2048);
    this.varBuf = new ByteBuffer(512);
    this.fnBuf = new ByteBuffer(8192);

    this.tVoid = 0; this.tBool = 0; this.tI32 = 0; this.tU32 = 0; this.tF32 = 0;
    this.tI64 = 0; this.tU64 = 0; this.tF64 = 0;
    this.tVec3U32 = 0; this.tVec4U32 = 0; this.tFnVoid = 0;
    this.tPtrFnBool = 0; this.tPtrFnI32 = 0; this.tPtrFnU32 = 0; this.tPtrFnF32 = 0;
    this.tPtrFnI64 = 0; this.tPtrFnU64 = 0; this.tPtrFnF64 = 0;
    this.tPtrInputVec3U32 = 0; this.tPtrInputU32 = 0;
    this.tPtrWgF32 = 0; this.tPtrWgI32 = 0; this.tPtrWgU32 = 0;
    this.tPtrSbI32 = 0; this.tPtrSbU32 = 0; this.tPtrSbF32 = 0;
    this.tPtrSbI64 = 0; this.tPtrSbU64 = 0; this.tPtrSbF64 = 0;
    this.tPtrUniI32 = 0; this.tPtrUniU32 = 0; this.tPtrUniF32 = 0;
    this.tPtrUniI64 = 0; this.tPtrUniU64 = 0; this.tPtrUniF64 = 0;
    this.idGlslExt = 0;

    this.cCount = 0;
    this.cCap = 64;
    unsafe { this.cKind = alloc(64 * 4) as i32*;
    this.cVal = alloc(64 * 4) as i32*;
    this.cId = alloc(64 * 4) as i32*; }
    this.c64Count = 0;
    this.c64Cap = 32;
    unsafe { this.c64Kind = alloc(32 * 4) as i32*;
    this.c64Val = alloc(32 * 8) as i64*;
    this.c64Id = alloc(32 * 4) as i32*; }
    this.cTrue = 0;
    this.cFalse = 0;

    this.idGidVar = 0; this.idWgIdVar = 0; this.idLidVar = 0; this.idNumWgVar = 0;
    this.idSgIdVar = 0; this.idSgSizeVar = 0; this.idSgInvIdVar = 0;
    this.idWgArrVar = 0;

    unsafe { this.sharedVarId = alloc(((prog.sharedCount + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= prog.sharedCount; i += 1) this.sharedVarId[i] = 0;
    this.devFnIdByModIdx = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= mod.fnCount; i += 1) this.devFnIdByModIdx[i] = 0; }

    this.bufCount = 0;
    this.bufVarId = 0 as i32*;
    this.bufElemKind = 0 as i32*;
    this.bufIdxByParam = 0 as i32*;
    this.uniCount = 0;
    this.uniVarId = 0;
    this.uniIdxByParam = 0 as i32*;
    this.ptrBufMap = 0 as i32*;
    this.ptrIdxMap = 0 as i32*;
    this.valVar = 0 as i32*;
    this.slotVar = 0 as i32*;
    this.slotBufMap = 0 as i32*;
    this.slotPromoted = 0 as i32*;
    this.pCopyVars = 0 as i32*;
    this.maxEdgeArgs = 0;
  }

  private resetForFunc(fn: MirFunc, cfg: GpuCfgInfo, f64ConstOk: u8*, isDeviceFn: bool): void {
    this.fn = fn;
    this.cfg = cfg;
    this.f64ConstOk = f64ConstOk;
    this.isDeviceFn = isDeviceFn;
    this.blkOpen = false;
    this.depth = 0;
    unsafe { this.emittedBlocks = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= fn.blkCount; i += 1) this.emittedBlocks[i] = 0; }

    let pc = fn.paramCount + 1;
    let vc = fn.valCount + 1;
    this.bufCount = 0;
    unsafe { this.bufVarId = alloc((pc as usize) * 4) as i32*;
    this.bufElemKind = alloc((pc as usize) * 4) as i32*;
    this.bufIdxByParam = alloc((pc as usize) * 4) as i32*; }
    this.uniCount = 0;
    this.uniVarId = 0;
    unsafe { this.uniIdxByParam = alloc((pc as usize) * 4) as i32*; }
    for (let i = 0; i < pc; i += 1) {
      unsafe { this.bufVarId[i] = 0;
      this.bufElemKind[i] = 0;
      this.bufIdxByParam[i] = -1;
      this.uniIdxByParam[i] = -1; }
    }

    unsafe { this.ptrBufMap = alloc((vc as usize) * 4) as i32*;
    this.ptrIdxMap = alloc((vc as usize) * 4) as i32*;
    this.valVar = alloc((vc as usize) * 4) as i32*;
    this.slotVar = alloc((vc as usize) * 4) as i32*;
    this.slotBufMap = alloc((vc as usize) * 4) as i32*;
    this.slotPromoted = alloc((vc as usize) * 4) as i32*; }
    for (let i = 0; i < vc; i += 1) {
      unsafe { this.ptrBufMap[i] = -1;
      this.ptrIdxMap[i] = -1;
      this.valVar[i] = 0;
      this.slotVar[i] = 0;
      this.slotBufMap[i] = -1;
      this.slotPromoted[i] = 0; }
    }
    this.pCopyVars = 0 as i32*;
    this.maxEdgeArgs = 0;
  }

  private emitPtrAccessChain(bIdx: i32, iVal: i32): i32 {
    let b = this.fnBuf;
    let idxId = this.emitLoadAs(iVal, 1) if iVal >= 0 else this.cI32(0);
    let acId = this.id();
    if (bIdx >= SPV_SHARED_BUF_BASE) {
      let slot = bIdx - SPV_SHARED_BUF_BASE;
      unsafe { let ek = this.prog.sharedElemKind[slot];
      let ePtrType = this.tPtrWgF32 if ek == 2 else (this.tPtrWgU32 if ek == 1 else this.tPtrWgI32);
      wOp(b, 65, 5); // OpAccessChain into Workgroup array
      w32(b, ePtrType); w32(b, acId); w32(b, this.sharedVarId[slot]); w32(b, idxId); }
      return acId;
    }
    unsafe { let ek = this.bufElemKind[bIdx];
    let ePtrType = this.tPtrSbF64 if ek == 5 else (
      this.tPtrSbU64 if ek == 4 else (
        this.tPtrSbI64 if ek == 3 else (
          this.tPtrSbF32 if ek == 2 else (this.tPtrSbU32 if ek == 1 else this.tPtrSbI32)
        )
      )
    );
    wOp(b, 65, 6); // OpAccessChain into StorageBuffer runtime array
    w32(b, ePtrType); w32(b, acId); w32(b, this.bufVarId[bIdx]); w32(b, this.cI32(0)); w32(b, idxId); }
    return acId;
  }

  private bufElemKindOf(bIdx: i32): i32 {
    if (bIdx >= SPV_SHARED_BUF_BASE) {
      unsafe { return this.prog.sharedElemKind[bIdx - SPV_SHARED_BUF_BASE]; }
    }
    unsafe { return this.bufElemKind[bIdx]; }
  }

  private id(): i32 {
    let r = this.nextId;
    this.nextId = r + 1;
    return r;
  }

  private typeKindCode(ty: i32): i32 {
    // 0=bool, 1=i32, 2=u32, 3=f32, 4=i64, 5=u64, 6=f64
    if (ty <= 0 || ty >= this.mod.tyCount) return 1;
    unsafe { let k = this.mod.tyKind[ty];
    if (k == MIR_TY_BOOL) return 0;
    if (k == MIR_TY_F32) return 3;
    if (k == MIR_TY_F64) {
      if (gSpvEnableF64) return 6;
      failGpuEmit("[spirv-mir] " as u8*, "unsupported scalar type 'f64' (no silent truncation to f32)" as u8*, 0 as u8*);
    }
    if (k == MIR_TY_INT && this.mod.tyBits[ty] == 64 && gSpvEnableI64) {
      return 5 if this.mod.tyLenOrRank[ty] == 0 else 4;
    }
    if (k == MIR_TY_INT && this.mod.tyBits[ty] != 32) {
      failGpuEmit("[spirv-mir] " as u8*, "unsupported integer width (only 32-bit i32/u32 supported)" as u8*, 0 as u8*);
    }
    if (k == MIR_TY_INT && this.mod.tyLenOrRank[ty] == 0) return 2; }
    return 1;
  }

  private spvTypeOf(ty: i32): i32 {
    let kc = this.typeKindCode(ty);
    if (kc == 0) return this.tBool;
    if (kc == 2) return this.tU32;
    if (kc == 3) return this.tF32;
    if (kc == 4) return this.tI64;
    if (kc == 5) return this.tU64;
    if (kc == 6) return this.tF64;
    return this.tI32;
  }

  private spvFnPtrTypeOf(ty: i32): i32 {
    let kc = this.typeKindCode(ty);
    if (kc == 0) return this.tPtrFnBool;
    if (kc == 2) return this.tPtrFnU32;
    if (kc == 3) return this.tPtrFnF32;
    if (kc == 4) return this.tPtrFnI64;
    if (kc == 5) return this.tPtrFnU64;
    if (kc == 6) return this.tPtrFnF64;
    return this.tPtrFnI32;
  }

  private getConst(kind: i32, val: i32): i32 {
    for (let i = 0; i < this.cCount; i += 1) {
      unsafe { if (this.cKind[i] == kind && this.cVal[i] == val) return this.cId[i]; }
    }
    if (this.cCount >= this.cCap) {
      let nc = this.cCap * 2;
      unsafe { let nk = alloc((nc as usize) * 4) as i32*;
      let nv = alloc((nc as usize) * 4) as i32*;
      let ni = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.cCount; i += 1) {
        nk[i] = this.cKind[i]; nv[i] = this.cVal[i]; ni[i] = this.cId[i];
      }
      this.cKind = nk; this.cVal = nv; this.cId = ni; } this.cCap = nc;
    }
    let cid = this.id();
    let tid = this.tI32 if kind == 0 else (this.tU32 if kind == 1 else this.tF32);
    wOp(this.typeBuf, 43, 4); // OpConstant
    w32(this.typeBuf, tid);
    w32(this.typeBuf, cid);
    w32(this.typeBuf, val);
    unsafe { this.cKind[this.cCount] = kind;
    this.cVal[this.cCount] = val;
    this.cId[this.cCount] = cid; }
    this.cCount += 1;
    return cid;
  }

  private getConst64(kind: i32, val: i64): i32 {
    for (let i = 0; i < this.c64Count; i += 1) {
      unsafe { if (this.c64Kind[i] == kind && this.c64Val[i] == val) return this.c64Id[i]; }
    }
    if (this.c64Count >= this.c64Cap) {
      let nc = this.c64Cap * 2;
      unsafe { let nk = alloc((nc as usize) * 4) as i32*;
      let nv = alloc((nc as usize) * 8) as i64*;
      let ni = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.c64Count; i += 1) {
        nk[i] = this.c64Kind[i]; nv[i] = this.c64Val[i]; ni[i] = this.c64Id[i];
      }
      this.c64Kind = nk; this.c64Val = nv; this.c64Id = ni; } this.c64Cap = nc;
    }
    let cid = this.id();
    let tid = this.tI64 if kind == 4 else (this.tU64 if kind == 5 else this.tF64);
    let lo = (val & (0xffffffff as i64)) as i32;
    let hi = ((val >> (32 as i64)) & (0xffffffff as i64)) as i32;
    wOp(this.typeBuf, 43, 5); // OpConstant (64-bit)
    w32(this.typeBuf, tid);
    w32(this.typeBuf, cid);
    w32(this.typeBuf, lo);
    w32(this.typeBuf, hi);
    unsafe { this.c64Kind[this.c64Count] = kind;
    this.c64Val[this.c64Count] = val;
    this.c64Id[this.c64Count] = cid; }
    this.c64Count += 1;
    return cid;
  }

  private cI32(v: i32): i32 { return this.getConst(0, v); }
  private cU32(v: i32): i32 { return this.getConst(1, v); }
  private cF32Word(bits: i32): i32 { return this.getConst(2, bits); }
  private cI64(v: i64): i32 { return this.getConst64(4, v); }
  private cU64(v: i64): i32 { return this.getConst64(5, v); }
  private cF64Bits(bits: i64): i32 { return this.getConst64(6, bits); }

  private emitZeroVal(ty: i32): i32 {
    let kc = this.typeKindCode(ty);
    if (kc == 0) return this.cFalse;
    if (kc == 2) return this.cU32(0);
    if (kc == 3) return this.cF32Word(0);
    if (kc == 4) return this.cI64(0 as i64);
    if (kc == 5) return this.cU64(0 as i64);
    if (kc == 6) return this.cF64Bits(0 as i64);
    return this.cI32(0);
  }

  private emitLoad(val: i32): i32 {
    unsafe { let ty = this.fn.valTy[val];
    let st = this.spvTypeOf(ty);
    let r = this.id();
    wOp(this.fnBuf, 61, 4); // OpLoad
    w32(this.fnBuf, st);
    w32(this.fnBuf, r);
    w32(this.fnBuf, this.valVar[val]);
    return r; }
  }

  private emitLoadAs(val: i32, wantKind: i32): i32 {
    unsafe { let gotKind = this.typeKindCode(this.fn.valTy[val]);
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
    if (gotKind == 4 && wantKind == 5) {
      let bc = this.id();
      wOp(this.fnBuf, 124, 4); w32(this.fnBuf, this.tU64); w32(this.fnBuf, bc); w32(this.fnBuf, lv);
      return bc;
    }
    if (gotKind == 5 && wantKind == 4) {
      let bc = this.id();
      wOp(this.fnBuf, 124, 4); w32(this.fnBuf, this.tI64); w32(this.fnBuf, bc); w32(this.fnBuf, lv);
      return bc;
    }
    return lv; }
  }

  private emitStoreVal(dst: i32, resId: i32): void {
    unsafe { if (dst < 0 || dst >= this.fn.valCount || this.valVar[dst] == 0) return; }
    wOp(this.fnBuf, 62, 3); // OpStore
    unsafe { w32(this.fnBuf, this.valVar[dst]); }
    w32(this.fnBuf, resId);
  }

  private emitEdgeCopies(targetBlk: i32, argStart: i32, argCount: i32): void {
    let fn = this.fn;
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    unsafe { let pStart = fn.blkParamStart[targetBlk];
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
    } }
  }

  private emitInst(ii: i32): void {
    let mod = this.mod;
    let fn = this.fn;
    let b = this.fnBuf;
    unsafe { let op = fn.instOp[ii] as i32;
    let ty = fn.instTy[ii];
    let dst = fn.instDstVal[ii];
    let ex = fn.instExtra[ii];
    let imm = fn.instImm64[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ast = fn.instArgStart[ii];
    let hasDst = dst >= 0 && dst < fn.valCount && this.valVar[dst] != 0;
    // Skip typeKindCode on elided f64 float literals (consumed strictly by CAST_FPTRUNC -> f32).
    if (op == MIR_OP_CONST_FLOAT && ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_F64) {
      if (dst >= 0 && dst < fn.valCount && this.f64ConstOk[dst] == (1 as u8)) return;
      if (gSpvEnableF64) {
        if (hasDst) this.emitStoreVal(dst, this.cF64Bits(imm));
        return;
      }
      failGpuEmit("[spirv-mir] " as u8*, "unsupported 'f64' float constant in GPU kernel" as u8*, 0 as u8*);
      return;
    }
    let isPtrTy = ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_PTR;
    let dKind = 1 if (isPtrTy || ty == TY_MIR_VOID) else this.typeKindCode(ty);
    let dType = this.tI32 if (isPtrTy || ty == TY_MIR_VOID) else this.spvTypeOf(ty);

    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_STACK_SLOT: {
        return;
      }
      case MIR_OP_STACK_LOAD: {
        let sl = fn.argPool[ast];
        if (sl >= 0 && sl < fn.valCount) {
          if (this.slotBufMap[sl] >= 0 && dst >= 0 && dst < fn.valCount) {
            this.ptrBufMap[dst] = this.slotBufMap[sl];
            this.ptrIdxMap[dst] = -1;
          } else if (hasDst && this.slotPromoted[sl] == 1 && this.slotVar[sl] != 0) {
            let r = this.id();
            wOp(b, 61, 4); w32(b, dType); w32(b, r); w32(b, this.slotVar[sl]);
            this.emitStoreVal(dst, r);
          } else if (hasDst || isPtrTy) {
            failGpuEmit("[spirv-mir] " as u8*, "unsupported non-promoted stack.load in GPU kernel" as u8*, 0 as u8*);
          }
        }
        return;
      }
      case MIR_OP_STACK_STORE: {
        let sl = fn.argPool[ast];
        let val = fn.argPool[ast + 1];
        if (sl >= 0 && sl < fn.valCount) {
          if (val >= 0 && val < fn.valCount && this.ptrBufMap[val] >= 0 && this.ptrIdxMap[val] < 0) {
            this.slotBufMap[sl] = this.ptrBufMap[val];
          } else if (this.slotPromoted[sl] == 1 && this.slotVar[sl] != 0) {
            let lv = this.emitLoad(val);
            wOp(b, 62, 3); w32(b, this.slotVar[sl]); w32(b, lv);
          } else {
            failGpuEmit("[spirv-mir] " as u8*, "unsupported non-promoted stack.store in GPU kernel" as u8*, 0 as u8*);
          }
        }
        return;
      }
      case MIR_OP_CONST_INT: {
        if (!hasDst) return;
        let cv = this.cI64(imm) if dKind == 4 else (
          this.cU64(imm) if dKind == 5 else (
            this.cU32(imm as i32) if dKind == 2 else this.cI32(imm as i32)
          )
        );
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
        if (ac < 1) return;
        let srcV = fn.argPool[ast];
        if (isPtrTy) {
          if (dst >= 0 && dst < fn.valCount && srcV >= 0 && srcV < fn.valCount && this.ptrBufMap[srcV] >= 0) {
            this.ptrBufMap[dst] = this.ptrBufMap[srcV];
            this.ptrIdxMap[dst] = this.ptrIdxMap[srcV];
            return;
          }
          failGpuEmit("[spirv-mir] " as u8*, "unsupported pointer copy from unmapped base" as u8*, 0 as u8*);
          return;
        }
        if (!hasDst) return;
        this.emitStoreVal(dst, this.emitLoadAs(srcV, dKind));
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
        if (ac < 2 || dst < 0 || dst >= fn.valCount) {
          failGpuEmit("[spirv-mir] " as u8*, "malformed index.addr in GPU kernel" as u8*, 0 as u8*);
          return;
        }
        let base = fn.argPool[ast];
        if (base < 0 || base >= fn.valCount || this.ptrBufMap[base] < 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported non-INDEX_ADDR pointer arithmetic (unknown base buffer)" as u8*, 0 as u8*);
          return;
        }
        if (this.ptrIdxMap[base] >= 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported chained pointer arithmetic (base pointer already has index offset)" as u8*, 0 as u8*);
          return;
        }
        this.ptrBufMap[dst] = this.ptrBufMap[base];
        this.ptrIdxMap[dst] = fn.argPool[ast + 1];
        return;
      }
      case MIR_OP_GLOBAL_LOAD: {
        if (dst >= 0 && dst < fn.valCount) {
          let gi = ex;
          if (gi >= 0 && gi < mod.globalCount && this.prog.sharedSlotByGlobal[gi] >= 0) {
            this.ptrBufMap[dst] = SPV_SHARED_BUF_BASE + this.prog.sharedSlotByGlobal[gi];
            this.ptrIdxMap[dst] = -1;
            return;
          }
        }
        failGpuEmit("[spirv-mir] " as u8*, "unsupported global load in GPU kernel" as u8*, 0 as u8*);
        return;
      }
      case MIR_OP_LOAD:
      case MIR_OP_ND_LOAD: {
        if (!hasDst || ac < 1) return;
        let ptrV = fn.argPool[ast];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported pointer arithmetic or unmapped buffer pointer in load" as u8*, 0 as u8*);
          return;
        }
        let ek = this.bufElemKindOf(bIdx);
        let eType = this.tF64 if ek == 5 else (
          this.tU64 if ek == 4 else (
            this.tI64 if ek == 3 else (
              this.tF32 if ek == 2 else (this.tU32 if ek == 1 else this.tI32)
            )
          )
        );
        let acId = this.emitPtrAccessChain(bIdx, iVal);
        let ldId = this.id();
        wOp(b, 61, 4); w32(b, eType); w32(b, ldId); w32(b, acId);
        let finalId = ldId;
        if (ek == 0 && dKind == 2) {
          finalId = this.id();
          wOp(b, 124, 4); w32(b, this.tU32); w32(b, finalId); w32(b, ldId);
        } else if (ek == 1 && dKind == 1) {
          finalId = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, finalId); w32(b, ldId);
        } else if (ek == 3 && dKind == 5) {
          finalId = this.id();
          wOp(b, 124, 4); w32(b, this.tU64); w32(b, finalId); w32(b, ldId);
        } else if (ek == 4 && dKind == 4) {
          finalId = this.id();
          wOp(b, 124, 4); w32(b, this.tI64); w32(b, finalId); w32(b, ldId);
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
        if (bIdx < 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported pointer arithmetic or unmapped buffer pointer in store" as u8*, 0 as u8*);
          return;
        }
        let ek = this.bufElemKindOf(bIdx);
        let wantKind = 6 if ek == 5 else (
          5 if ek == 4 else (
            4 if ek == 3 else (
              3 if ek == 2 else (2 if ek == 1 else 1)
            )
          )
        );
        let acId = this.emitPtrAccessChain(bIdx, iVal);
        let vId = this.emitLoadAs(valV, wantKind);
        wOp(b, 62, 3); w32(b, acId); w32(b, vId);
        return;
      }
      case MIR_OP_ATOMIC_RMW: {
        if (ac < 2) return;
        let ptrV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported unmapped pointer in atomic op" as u8*, 0 as u8*);
          return;
        }
        let ek = this.bufElemKindOf(bIdx);
        if (ek == 2) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported float atomic operation in SPIR-V backend" as u8*, 0 as u8*);
          return;
        }
        let wantKind = 2 if ek == 1 else 1;
        let eType = this.tU32 if ek == 1 else this.tI32;
        let acId = this.emitPtrAccessChain(bIdx, iVal);
        let scopeId = this.cU32(2 if bIdx >= SPV_SHARED_BUF_BASE else 1); // Workgroup vs Device
        let semId = this.cU32(0); // Relaxed
        let vId = this.emitLoadAs(valV, wantKind);
        let sop = 234; // OpAtomicIAdd
        if (ex == BUILTIN_ATOMIC_SUB) sop = 235;
        else if (ex == BUILTIN_ATOMIC_MIN) sop = 237 if ek == 1 else 236;
        else if (ex == BUILTIN_ATOMIC_MAX) sop = 239 if ek == 1 else 238;
        else if (ex == BUILTIN_ATOMIC_AND) sop = 240;
        else if (ex == BUILTIN_ATOMIC_OR) sop = 241;
        else if (ex == BUILTIN_ATOMIC_XOR) sop = 242;
        else if (ex == BUILTIN_ATOMIC_XCHG) sop = 229;
        else if (ex != BUILTIN_ATOMIC_ADD) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported atomic RMW operation in SPIR-V backend" as u8*, 0 as u8*);
        }
        let r = this.id();
        wOp(b, sop, 7); w32(b, eType); w32(b, r); w32(b, acId); w32(b, scopeId); w32(b, semId); w32(b, vId);
        if (hasDst) {
          let finalId = r;
          if (ek == 0 && dKind == 2) {
            finalId = this.id();
            wOp(b, 124, 4); w32(b, this.tU32); w32(b, finalId); w32(b, r);
          } else if (ek == 1 && dKind == 1) {
            finalId = this.id();
            wOp(b, 124, 4); w32(b, this.tI32); w32(b, finalId); w32(b, r);
          }
          this.emitStoreVal(dst, finalId);
        }
        return;
      }
      case MIR_OP_ATOMIC_CAS: {
        if (ac < 3) return;
        let ptrV = fn.argPool[ast];
        let expV = fn.argPool[ast + 1];
        let desV = fn.argPool[ast + 2];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx < 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported unmapped pointer in atomicCAS" as u8*, 0 as u8*);
          return;
        }
        let ek = this.bufElemKindOf(bIdx);
        if (ek == 2) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported float atomicCAS in SPIR-V backend" as u8*, 0 as u8*);
          return;
        }
        let wantKind = 2 if ek == 1 else 1;
        let eType = this.tU32 if ek == 1 else this.tI32;
        let acId = this.emitPtrAccessChain(bIdx, iVal);
        let scopeId = this.cU32(2 if bIdx >= SPV_SHARED_BUF_BASE else 1);
        let semId = this.cU32(0);
        let expId = this.emitLoadAs(expV, wantKind);
        let desId = this.emitLoadAs(desV, wantKind);
        let r = this.id();
        // OpAtomicCompareExchange (230): ptr, scope, equalSem, unequalSem, value(desired), comparator(expected)
        wOp(b, 230, 9); w32(b, eType); w32(b, r); w32(b, acId); w32(b, scopeId); w32(b, semId); w32(b, semId); w32(b, desId); w32(b, expId);
        if (hasDst) {
          let finalId = r;
          if (ek == 0 && dKind == 2) {
            finalId = this.id();
            wOp(b, 124, 4); w32(b, this.tU32); w32(b, finalId); w32(b, r);
          } else if (ek == 1 && dKind == 1) {
            finalId = this.id();
            wOp(b, 124, 4); w32(b, this.tI32); w32(b, finalId); w32(b, r);
          }
          this.emitStoreVal(dst, finalId);
        }
        return;
      }
      case MIR_OP_CALL: {
        let calleeIdx = ex;
        if (!isGpuDeviceFnIdx(mod, calleeIdx) || this.devFnIdByModIdx[calleeIdx] == 0) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported call to non-inlined function in GPU kernel" as u8*, 0 as u8*);
          return;
        }
        let cf = mod.getFunc(calleeIdx);
        let retVoid = cf.retTy == TY_MIR_VOID || mod.tyKind[cf.retTy] == MIR_TY_VOID;
        let retSpvT = this.tVoid if retVoid else this.spvTypeOf(cf.retTy);
        let rId = this.id();
        let argIds = alloc(((ac + 1) as usize) * 4) as i32*;
        for (let k = 0; k < ac; k += 1) {
          let pk = this.typeKindCode(cf.valTy[cf.paramValStart + k]);
          argIds[k] = this.emitLoadAs(fn.argPool[ast + k], pk);
        }
        wOp(b, 57, 4 + ac); // OpFunctionCall
        w32(b, retSpvT); w32(b, rId); w32(b, this.devFnIdByModIdx[calleeIdx]);
        for (let k = 0; k < ac; k += 1) w32(b, argIds[k]);
        if (hasDst && !retVoid) this.emitStoreVal(dst, rId);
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
        let fk = 6 if dKind == 6 else 3;
        let fType = this.tF64 if fk == 6 else this.tF32;
        let a0 = this.emitLoadAs(fn.argPool[ast], fk);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], fk);
        let sop = 129; // OpFAdd
        if (op == MIR_OP_FSUB) sop = 131; // OpFSub
        else if (op == MIR_OP_FMUL) sop = 133; // OpFMul
        else if (op == MIR_OP_FDIV) sop = 136; // OpFDiv
        else if (op == MIR_OP_FREM) sop = 140; // OpFRem
        let r = this.id();
        wOp(b, sop, 5); w32(b, fType); w32(b, r); w32(b, a0); w32(b, a1);
        this.emitStoreVal(dst, r);
        return;
      }
      case MIR_OP_FMA: {
        if (!hasDst || ac < 3) return;
        let fk = 6 if dKind == 6 else 3;
        let fType = this.tF64 if fk == 6 else this.tF32;
        let a0 = this.emitLoadAs(fn.argPool[ast], fk);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], fk);
        let a2 = this.emitLoadAs(fn.argPool[ast + 2], fk);
        let r = this.id();
        wOp(b, 12, 8); // OpExtInst GLSL.std.450 Fma (50)
        w32(b, fType); w32(b, r); w32(b, this.idGlslExt); w32(b, 50);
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
        let fk = 6 if dKind == 6 else 3;
        let fType = this.tF64 if fk == 6 else this.tF32;
        let a0 = this.emitLoadAs(fn.argPool[ast], fk);
        let r = this.id();
        wOp(b, 127, 4); w32(b, fType); w32(b, r); w32(b, a0); // OpFNegate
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
        let opK = this.typeKindCode(fn.valTy[fn.argPool[ast]]);
        let is64 = opK == 4 || opK == 5;
        let wk = (5 if isU else 4) if is64 else (2 if isU else 1);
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
        let fk = 6 if this.typeKindCode(fn.valTy[fn.argPool[ast]]) == 6 else 3;
        let a0 = this.emitLoadAs(fn.argPool[ast], fk);
        let a1 = this.emitLoadAs(fn.argPool[ast + 1], fk);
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
        if (ex == CAST_PTRTOINT || ex == CAST_INTTOPTR) {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported pointer cast in GPU kernel" as u8*, 0 as u8*);
          return;
        }
        let srcTy = fn.valTy[srcV];
        if (ex == CAST_FPTRUNC && mod.tyKind[srcTy] == MIR_TY_F64 && mod.tyKind[ty] == MIR_TY_F32 && this.f64ConstOk[srcV] == (1 as u8)) {
          let defI = fn.valDefInst[srcV];
          let cv = this.cF32Word(f64BitsToF32Word(fn.instImm64[defI]));
          this.emitStoreVal(dst, cv);
          return;
        }
        let sKind = this.typeKindCode(srcTy);
        let sv = this.emitLoad(srcV);
        if (sKind == dKind) {
          this.emitStoreVal(dst, sv);
          return;
        }
        let r = this.id();
        if (ex == CAST_BITCAST || (sKind == 1 && dKind == 2) || (sKind == 2 && dKind == 1) || (sKind == 4 && dKind == 5) || (sKind == 5 && dKind == 4)) {
          wOp(b, 124, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpBitcast
        } else if (ex == CAST_FPEXT || ex == CAST_FPTRUNC || ((sKind == 3 && dKind == 6) || (sKind == 6 && dKind == 3))) {
          wOp(b, 115, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpFConvert
        } else if (ex == CAST_SEXT || (sKind == 1 && dKind == 4)) {
          wOp(b, 114, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpSConvert
        } else if (ex == CAST_ZEXT || (sKind == 2 && dKind == 5)) {
          wOp(b, 113, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpUConvert
        } else if (ex == CAST_TRUNC && (dKind == 1 || dKind == 2)) {
          let sop = 113 if dKind == 2 else 114;
          wOp(b, sop, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpUConvert / OpSConvert
        } else if (ex == CAST_SITOFP || ((sKind == 1 || sKind == 4) && (dKind == 3 || dKind == 6))) {
          wOp(b, 112, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpConvertSToF
        } else if (ex == CAST_UITOFP || ((sKind == 2 || sKind == 5) && (dKind == 3 || dKind == 6))) {
          wOp(b, 111, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpConvertUToF
        } else if (ex == CAST_FPTOSI || ((sKind == 3 || sKind == 6) && (dKind == 1 || dKind == 4))) {
          wOp(b, 110, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpConvertFToS
        } else if (ex == CAST_FPTOUI || ((sKind == 3 || sKind == 6) && (dKind == 2 || dKind == 5))) {
          wOp(b, 109, 4); w32(b, dType); w32(b, r); w32(b, sv); // OpConvertFToU
        } else if (sKind == 0 && (dKind == 1 || dKind == 2 || dKind == 4 || dKind == 5)) {
          let one = this.cU64(1 as i64) if dKind == 5 else (this.cI64(1 as i64) if dKind == 4 else (this.cU32(1) if dKind == 2 else this.cI32(1)));
          let zero = this.cU64(0 as i64) if dKind == 5 else (this.cI64(0 as i64) if dKind == 4 else (this.cU32(0) if dKind == 2 else this.cI32(0)));
          wOp(b, 169, 6); w32(b, dType); w32(b, r); w32(b, sv); w32(b, one); w32(b, zero);
        } else if (dKind == 0 && (sKind == 1 || sKind == 2 || sKind == 4 || sKind == 5)) {
          let zero = this.cU64(0 as i64) if sKind == 5 else (this.cI64(0 as i64) if sKind == 4 else (this.cU32(0) if sKind == 2 else this.cI32(0)));
          wOp(b, 171, 5); w32(b, this.tBool); w32(b, r); w32(b, sv); w32(b, zero);
        } else {
          failGpuEmit("[spirv-mir] " as u8*, "unsupported cast operation in GPU kernel" as u8*, 0 as u8*);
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
          failGpuEmit("[spirv-mir] " as u8*, "unsupported subgroup operation in GPU kernel" as u8*, 0 as u8*);
        }
        return;
      }
      case MIR_OP_BUILTIN: {
        if (ex == BUILTIN_MIR_SP_RESTORE) return;
        if (ex == BUILTIN_WORKGROUP_STORE_F32 && ac >= 2) {
          let idxId = this.emitLoadAs(fn.argPool[ast], 1);
          let valId = this.emitLoadAs(fn.argPool[ast + 1], 3);
          let acId = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrWgF32); w32(b, acId); w32(b, this.idWgArrVar); w32(b, idxId);
          wOp(b, 62, 3); w32(b, acId); w32(b, valId);
          return;
        }
        if (!hasDst) return;
        if (ex == BUILTIN_MIR_SP_SAVE) {
          this.emitStoreVal(dst, this.cI32(0));
        } else if (ex == BUILTIN_THREAD_ID_X || ex == BUILTIN_THREAD_ID_Y || ex == BUILTIN_THREAD_ID_Z) {
          let comp = 0 if ex == BUILTIN_THREAD_ID_X else (1 if ex == BUILTIN_THREAD_ID_Y else 2);
          let ptrEl = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrInputU32); w32(b, ptrEl); w32(b, this.idGidVar); w32(b, this.cI32(comp));
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, ptrEl);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_WORKGROUP_ID_X || ex == BUILTIN_WORKGROUP_ID_Y || ex == BUILTIN_WORKGROUP_ID_Z) {
          let comp = 0 if ex == BUILTIN_WORKGROUP_ID_X else (1 if ex == BUILTIN_WORKGROUP_ID_Y else 2);
          let ptrEl = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrInputU32); w32(b, ptrEl); w32(b, this.idWgIdVar); w32(b, this.cI32(comp));
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, ptrEl);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_LOCAL_ID_X || ex == BUILTIN_LOCAL_ID_Y || ex == BUILTIN_LOCAL_ID_Z) {
          let comp = 0 if ex == BUILTIN_LOCAL_ID_X else (1 if ex == BUILTIN_LOCAL_ID_Y else 2);
          let ptrEl = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrInputU32); w32(b, ptrEl); w32(b, this.idLidVar); w32(b, this.cI32(comp));
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, ptrEl);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_NUM_WORKGROUPS_X || ex == BUILTIN_NUM_WORKGROUPS_Y || ex == BUILTIN_NUM_WORKGROUPS_Z) {
          let comp = 0 if ex == BUILTIN_NUM_WORKGROUPS_X else (1 if ex == BUILTIN_NUM_WORKGROUPS_Y else 2);
          let ptrEl = this.id();
          wOp(b, 65, 5); w32(b, this.tPtrInputU32); w32(b, ptrEl); w32(b, this.idNumWgVar); w32(b, this.cI32(comp));
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, ptrEl);
          let iv = this.id();
          wOp(b, 124, 4); w32(b, this.tI32); w32(b, iv); w32(b, uv);
          this.emitStoreVal(dst, iv);
        } else if (ex == BUILTIN_SUBGROUP_ID || ex == BUILTIN_SUBGROUP_SIZE || ex == BUILTIN_SUBGROUP_INVOCATION_ID) {
          let srcVar = this.idSgIdVar if ex == BUILTIN_SUBGROUP_ID else (this.idSgSizeVar if ex == BUILTIN_SUBGROUP_SIZE else this.idSgInvIdVar);
          let uv = this.id();
          wOp(b, 61, 4); w32(b, this.tU32); w32(b, uv); w32(b, srcVar);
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
          failGpuEmit("[spirv-mir] " as u8*, "unsupported builtin in GPU kernel" as u8*, 0 as u8*);
        }
        return;
      }
      default: {
        failGpuEmit("[spirv-mir] " as u8*, "unsupported MIR opcode: " as u8*, mirOpName(op));
        return;
      }
    } }
  }

  private startBlock(lbl: i32): void {
    wOp(this.fnBuf, 248, 2); // OpLabel
    w32(this.fnBuf, lbl);
    this.blkOpen = true;
  }

  private emitBr(lbl: i32): void {
    if (!this.blkOpen) return;
    wOp(this.fnBuf, 249, 2); // OpBranch
    w32(this.fnBuf, lbl);
    this.blkOpen = false;
  }

  private emitRetVal(rv: i32): void {
    if (!this.blkOpen) return;
    unsafe { if (this.isDeviceFn && this.fn.retTy != TY_MIR_VOID && this.mod.tyKind[this.fn.retTy] != MIR_TY_VOID && rv >= 0) {
      let lv = this.emitLoad(rv);
      wOp(this.fnBuf, 254, 2); // OpReturnValue
      w32(this.fnBuf, lv);
      this.blkOpen = false;
      return;
    } }
    wOp(this.fnBuf, 253, 1); // OpReturn
    this.blkOpen = false;
  }

  private emitRet(): void {
    if (!this.blkOpen) return;
    unsafe { if (this.isDeviceFn && this.fn.retTy != TY_MIR_VOID && this.mod.tyKind[this.fn.retTy] != MIR_TY_VOID) {
      let zv = this.emitZeroVal(this.fn.retTy);
      wOp(this.fnBuf, 254, 2); // OpReturnValue
      w32(this.fnBuf, zv);
      this.blkOpen = false;
      return;
    } }
    wOp(this.fnBuf, 253, 1); // OpReturn
    this.blkOpen = false;
  }

  private emitUnreach(): void {
    if (!this.blkOpen) return;
    wOp(this.fnBuf, 255, 1); // OpUnreachable
    this.blkOpen = false;
  }

  private emitInstsOf(bi: i32): void {
    unsafe { let ii = this.fn.blkFirstInst[bi];
    while (ii >= 0) {
      this.emitInst(ii);
      ii = this.fn.instNext[ii];
    } }
  }

  private isLoopExitEdge(targetBlk: i32, loopHdr: i32, loopMerge: i32, loopContBlk: i32): bool {
    if (loopHdr < 0) return false;
    return targetBlk == loopHdr || targetBlk == loopMerge || targetBlk == loopContBlk;
  }

  private emitEdgeAction(
    targetBlk: i32,
    argStart: i32,
    argCount: i32,
    stopBlk: i32,
    loopHdr: i32,
    loopMerge: i32,
    loopContBlk: i32,
    lMergeLbl: i32,
    lContLbl: i32,
    stopLbl: i32
  ): void {
    this.emitEdgeCopies(targetBlk, argStart, argCount);
    if (targetBlk == stopBlk) {
      if (stopLbl > 0) this.emitBr(stopLbl);
      return;
    }
    if (loopHdr >= 0 && (targetBlk == loopHdr || targetBlk == loopContBlk)) {
      this.emitBr(lContLbl);
      return;
    }
    if (loopHdr >= 0 && targetBlk == loopMerge) {
      this.emitBr(lMergeLbl);
      return;
    }
    this.emitRegion(targetBlk, stopBlk, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, stopLbl, false);
  }

  private emitRegion(
    startBlk: i32,
    stopBlk: i32,
    loopHdr: i32,
    loopMerge: i32,
    loopContBlk: i32,
    lMergeLbl: i32,
    lContLbl: i32,
    stopLbl: i32,
    enterLoopBody: bool
  ): void {
    let fn = this.fn;
    let b = this.fnBuf;
    let n = fn.blkCount;
    let cfg = this.cfg;
    this.depth += 1;
    if (this.depth > 512) {
      failGpuEmit("[spirv-mir] " as u8*, "CFG nesting depth exceeded limit in structured SPIR-V emitter" as u8*, 0 as u8*);
    }

    let cur = startBlk;
    let allowEnter = enterLoopBody;
    while (cur >= 0 && cur < n && this.blkOpen) {
      if (cur == stopBlk) {
        if (stopLbl > 0) this.emitBr(stopLbl);
        break;
      }
      if (loopHdr >= 0 && !allowEnter) {
        if (cur == loopHdr || cur == loopContBlk) {
          this.emitBr(lContLbl);
          break;
        }
        if (cur == loopMerge) {
          this.emitBr(lMergeLbl);
          break;
        }
      }

      // Structured natural loop using OpLoopMerge.
      unsafe { if (cfg.isLoopHdr[cur] != (0 as u8) && !allowEnter) {
        let lm = cfg.loopMerge[cur];
        let lc = cfg.loopContBlk[cur];
        let innerHdrLbl = this.id();
        let innerBodyLbl = this.id();
        let innerContLbl = this.id();
        let innerMergeLbl = this.id();

        this.emitBr(innerHdrLbl);
        this.startBlock(innerHdrLbl);
        wOp(b, 246, 4); w32(b, innerMergeLbl); w32(b, innerContLbl); w32(b, 0); // OpLoopMerge
        this.emitBr(innerBodyLbl);

        this.startBlock(innerBodyLbl);
        this.emitRegion(cur, lm, cur, lm, lc, innerMergeLbl, innerContLbl, innerMergeLbl, true);
        if (this.blkOpen) this.emitBr(innerContLbl);

        this.startBlock(innerContLbl);
        if (lc >= 0) {
          this.emitInstsOf(lc);
          this.emitEdgeCopies(cur, fn.blkArg0Start[lc], fn.blkArg0Count[lc]);
        }
        this.emitBr(innerHdrLbl);

        this.startBlock(innerMergeLbl);
        if (lm >= 0 && lm != stopBlk) {
          cur = lm;
          allowEnter = false;
          continue;
        }
        if (lm == stopBlk && stopLbl > 0) {
          this.emitBr(stopLbl);
        } else if (lm < 0) {
          this.emitUnreach();
        }
        break;
      } }
      allowEnter = false;

      unsafe { if (this.emittedBlocks[cur] > 0 && cfg.hasBarrierOrSg[cur] != (0 as u8)) {
        failGpuEmit("[spirv-mir] " as u8*, "cannot structure CFG without duplicating barrier/subgroup block" as u8*, 0 as u8*);
      }
      if (this.emittedBlocks[cur] > 4) {
        failGpuEmit("[spirv-mir] " as u8*, "CFG block duplication limit exceeded in structured SPIR-V emitter" as u8*, 0 as u8*);
      }
      this.emittedBlocks[cur] += 1; }

      this.emitInstsOf(cur);
      unsafe { let top = fn.blkTermOp[cur];
      if (top == TERM_RET || top == TERM_UNREACHABLE) {
        if (top == TERM_RET) this.emitRetVal(fn.blkRetVal[cur]);
        else this.emitRet();
        break;
      } else if (top == TERM_JMP) {
        let s0 = fn.blkSucc0[cur];
        this.emitEdgeCopies(s0, fn.blkArg0Start[cur], fn.blkArg0Count[cur]);
        if (s0 == stopBlk) {
          if (stopLbl > 0) this.emitBr(stopLbl);
          break;
        }
        if (this.isLoopExitEdge(s0, loopHdr, loopMerge, loopContBlk)) {
          this.emitBr(lMergeLbl if s0 == loopMerge else lContLbl);
          break;
        }
        cur = s0;
        continue;
      } else if (top == TERM_BR) {
        let s0 = fn.blkSucc0[cur];
        let s1 = fn.blkSucc1[cur];
        let a0s = fn.blkArg0Start[cur];
        let a0c = fn.blkArg0Count[cur];
        let a1s = fn.blkArg1Start[cur];
        let a1c = fn.blkArg1Count[cur];
        let cv = fn.blkCondVal[cur];
        if (s0 == s1) {
          this.emitEdgeCopies(s0, a0s, a0c);
          if (s0 == stopBlk) {
            if (stopLbl > 0) this.emitBr(stopLbl);
            break;
          }
          if (this.isLoopExitEdge(s0, loopHdr, loopMerge, loopContBlk)) {
            this.emitBr(lMergeLbl if s0 == loopMerge else lContLbl);
            break;
          }
          cur = s0;
          continue;
        }

        // Loop exit fast-paths: merge block is the stay-in-loop block (zero dead merge blocks).
        if (loopHdr >= 0 && s1 == loopMerge && !this.isLoopExitEdge(s0, loopHdr, loopMerge, loopContBlk)) {
          let brkLbl = this.id();
          let stayLbl = this.id();
          let condId = this.emitLoad(cv);
          wOp(b, 247, 3); w32(b, stayLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, stayLbl); w32(b, brkLbl);
          this.blkOpen = false;
          this.startBlock(brkLbl);
          this.emitEdgeCopies(s1, a1s, a1c);
          this.emitBr(lMergeLbl);
          this.startBlock(stayLbl);
          this.emitEdgeCopies(s0, a0s, a0c);
          cur = s0;
          continue;
        }
        if (loopHdr >= 0 && s0 == loopMerge && !this.isLoopExitEdge(s1, loopHdr, loopMerge, loopContBlk)) {
          let brkLbl = this.id();
          let stayLbl = this.id();
          let condId = this.emitLoad(cv);
          wOp(b, 247, 3); w32(b, stayLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, brkLbl); w32(b, stayLbl);
          this.blkOpen = false;
          this.startBlock(brkLbl);
          this.emitEdgeCopies(s0, a0s, a0c);
          this.emitBr(lMergeLbl);
          this.startBlock(stayLbl);
          this.emitEdgeCopies(s1, a1s, a1c);
          cur = s1;
          continue;
        }
        if (loopHdr >= 0 && (s0 == loopHdr || s0 == loopContBlk) && s1 == loopMerge) {
          let contLbl = this.id();
          let brkLbl = this.id();
          let condId = this.emitLoad(cv);
          wOp(b, 247, 3); w32(b, brkLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, contLbl); w32(b, brkLbl);
          this.blkOpen = false;
          this.startBlock(contLbl);
          this.emitEdgeCopies(s0, a0s, a0c);
          this.emitBr(lContLbl);
          this.startBlock(brkLbl);
          this.emitEdgeCopies(s1, a1s, a1c);
          this.emitBr(lMergeLbl);
          break;
        }
        if (loopHdr >= 0 && (s1 == loopHdr || s1 == loopContBlk) && s0 == loopMerge) {
          let brkLbl = this.id();
          let contLbl = this.id();
          let condId = this.emitLoad(cv);
          wOp(b, 247, 3); w32(b, contLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, brkLbl); w32(b, contLbl);
          this.blkOpen = false;
          this.startBlock(brkLbl);
          this.emitEdgeCopies(s0, a0s, a0c);
          this.emitBr(lMergeLbl);
          this.startBlock(contLbl);
          this.emitEdgeCopies(s1, a1s, a1c);
          this.emitBr(lContLbl);
          break;
        }

        let merge = cfg.ipdom[cur];
        if (merge < 0) merge = stopBlk;
        let condId = this.emitLoad(cv);

        if (merge >= 0 && s1 == merge && a1c == 0) {
          let thenLbl = this.id();
          let mergeLbl = this.id();
          wOp(b, 247, 3); w32(b, mergeLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, thenLbl); w32(b, mergeLbl);
          this.blkOpen = false;
          this.startBlock(thenLbl);
          this.emitEdgeAction(s0, a0s, a0c, merge, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, mergeLbl);
          if (this.blkOpen) this.emitBr(mergeLbl);
          this.startBlock(mergeLbl);
        } else if (merge >= 0 && s0 == merge && a0c == 0) {
          let elseLbl = this.id();
          let mergeLbl = this.id();
          wOp(b, 247, 3); w32(b, mergeLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, mergeLbl); w32(b, elseLbl);
          this.blkOpen = false;
          this.startBlock(elseLbl);
          this.emitEdgeAction(s1, a1s, a1c, merge, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, mergeLbl);
          if (this.blkOpen) this.emitBr(mergeLbl);
          this.startBlock(mergeLbl);
        } else if (merge < 0) {
          // Neither arm shares an internal post-dominator: use elseLbl as selection merge
          // so the merge block is directly reachable with no dead OpUnreachable block.
          let thenLbl = this.id();
          let elseLbl = this.id();
          wOp(b, 247, 3); w32(b, elseLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, thenLbl); w32(b, elseLbl);
          this.blkOpen = false;
          this.startBlock(thenLbl);
          this.emitEdgeAction(s0, a0s, a0c, -1, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, 0);
          if (this.blkOpen) this.emitRet();
          this.startBlock(elseLbl);
          this.emitEdgeAction(s1, a1s, a1c, -1, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, 0);
          if (this.blkOpen) this.emitRet();
          break;
        } else {
          let thenLbl = this.id();
          let elseLbl = this.id();
          let mergeLbl = this.id();
          wOp(b, 247, 3); w32(b, mergeLbl); w32(b, 0); // OpSelectionMerge
          wOp(b, 250, 4); w32(b, condId); w32(b, thenLbl); w32(b, elseLbl);
          this.blkOpen = false;
          this.startBlock(thenLbl);
          this.emitEdgeAction(s0, a0s, a0c, merge, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, mergeLbl);
          if (this.blkOpen) this.emitBr(mergeLbl);
          this.startBlock(elseLbl);
          this.emitEdgeAction(s1, a1s, a1c, merge, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, mergeLbl);
          if (this.blkOpen) this.emitBr(mergeLbl);
          this.startBlock(mergeLbl);
        }

        if (merge >= 0 && merge != stopBlk) {
          cur = merge;
          continue;
        }
        if (merge == stopBlk && stopLbl > 0) {
          this.emitBr(stopLbl);
        }
        break;
      } else if (top == TERM_SWITCH) {
        let cv = fn.blkCondVal[cur];
        let swS = fn.blkSwitchStart[cur];
        let swC = fn.blkSwitchCount[cur];
        let merge = cfg.ipdom[cur];
        if (merge < 0) merge = stopBlk;
        let swValId = this.emitLoadAs(cv, 1);
        let swMerge = this.id();
        let defLbl = this.id();
        let caseLbls = alloc(((swC + 1) as usize) * 4) as i32*;
        for (let k = 0; k < swC; k += 1) caseLbls[k] = this.id();
        wOp(b, 247, 3); w32(b, swMerge); w32(b, 0); // OpSelectionMerge
        wOp(b, 251, 3 + swC * 2); w32(b, swValId); w32(b, defLbl);
        for (let k = 0; k < swC; k += 1) { w32(b, fn.switchVals[swS + k] as i32); w32(b, caseLbls[k]); }
        this.blkOpen = false;
        for (let k = 0; k < swC; k += 1) {
          this.startBlock(caseLbls[k]);
          this.emitEdgeAction(fn.switchTargets[swS + k], 0, 0, merge, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, swMerge);
          if (this.blkOpen) this.emitBr(swMerge);
        }
        this.startBlock(defLbl);
        this.emitEdgeAction(fn.blkSucc0[cur], 0, 0, merge, loopHdr, loopMerge, loopContBlk, lMergeLbl, lContLbl, swMerge);
        if (this.blkOpen) this.emitBr(swMerge);
        this.startBlock(swMerge);
        if (merge >= 0 && merge != stopBlk) {
          cur = merge;
          continue;
        }
        if (merge == stopBlk && stopLbl > 0) {
          this.emitBr(stopLbl);
        }
        break;
      } else {
        break;
      } }
    }
    this.depth -= 1;
  }

  private promoteSlotsAndScan(): i32 {
    let fn = this.fn;
    let vc = fn.valCount;
    let maxEdge = 0;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { if (fn.blkArg0Count[bi] > maxEdge) maxEdge = fn.blkArg0Count[bi];
      if (fn.blkArg1Count[bi] > maxEdge) maxEdge = fn.blkArg1Count[bi];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) this.slotPromoted[dst] = 1;
        }
        ii = fn.instNext[ii];
      } }
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { let ii = fn.blkFirstInst[bi];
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
      } }
    }
    this.maxEdgeArgs = maxEdge;
    return maxEdge;
  }

  private allocFnLocals(skipParams: bool): void {
    let mod = this.mod;
    let fn = this.fn;
    let vc = fn.valCount;
    for (let p = 0; p < fn.paramCount; p += 1) {
      unsafe { if (skipParams && this.uniIdxByParam[p] < 0) continue; }
      let pv = fn.paramValStart + p;
      unsafe { if (mod.tyKind[fn.valTy[pv]] == MIR_TY_PTR) continue; }
      let vid = this.id();
      unsafe { wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(fn.valTy[pv])); w32(this.fnBuf, vid); w32(this.fnBuf, SC_FUNCTION);
      this.valVar[pv] = vid; }
    }
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      unsafe { let bps = fn.blkParamStart[bi];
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
            if (mod.tyKind[eTy] != MIR_TY_PTR) {
              let sid = this.id();
              wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(eTy)); w32(this.fnBuf, sid); w32(this.fnBuf, SC_FUNCTION);
              this.slotVar[dst] = sid;
            }
          } else if (
            this.valVar[dst] == 0 && op != MIR_OP_INDEX_ADDR && op != MIR_OP_STACK_SLOT &&
            fn.valTy[dst] != TY_MIR_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_PTR
          ) {
            if (!(mod.tyKind[fn.valTy[dst]] == MIR_TY_F64 && this.f64ConstOk[dst] == (1 as u8))) {
              let vid = this.id();
              wOp(this.fnBuf, 59, 4); w32(this.fnBuf, this.spvFnPtrTypeOf(fn.valTy[dst])); w32(this.fnBuf, vid); w32(this.fnBuf, SC_FUNCTION);
              this.valVar[dst] = vid;
            }
          }
        }
        ii = fn.instNext[ii];
      } }
    }
    if (this.maxEdgeArgs > 1) {
      let bkMax = 7;
      let totalPc = bkMax * this.maxEdgeArgs;
      unsafe { this.pCopyVars = alloc((totalPc as usize) * 4) as i32*; }
      for (let bk = 0; bk < bkMax; bk += 1) {
        let pft = this.tPtrFnBool if bk == 0 else (
          this.tPtrFnI32 if bk == 1 else (
            this.tPtrFnU32 if bk == 2 else (
              this.tPtrFnF32 if bk == 3 else (
                this.tPtrFnI64 if bk == 4 else (this.tPtrFnU64 if bk == 5 else this.tPtrFnF64)
              )
            )
          )
        );
        if (pft == 0) continue;
        for (let k = 0; k < this.maxEdgeArgs; k += 1) {
          let tid = this.id();
          wOp(this.fnBuf, 59, 4); w32(this.fnBuf, pft); w32(this.fnBuf, tid); w32(this.fnBuf, SC_FUNCTION);
          unsafe { this.pCopyVars[bk * this.maxEdgeArgs + k] = tid; }
        }
      }
    }
  }

  emitModule(kFns: usize*, kCfgs: usize*, kMasks: usize*, dFns: usize*, dCfgs: usize*, dMasks: usize*): ByteBuffer {
    let mod = this.mod;
    let prog = this.prog;

    // 1. Module-wide feature scan across all kernels.
    let usesGid = false;
    let usesWgId = false;
    let usesLid = false;
    let usesNumWg = false;
    let usesSgId = false;
    let usesSgSize = false;
    let usesSgInvId = false;
    let usesSgArith = false;
    let usesSgShuffle = false;
    let usesSgBallot = false;
    let usesWgMem = false;

    unsafe { let kUsesGid = alloc(((prog.kernelCount + 1) as usize)) as u8*;
    let kUsesWgId = alloc(((prog.kernelCount + 1) as usize)) as u8*;
    let kUsesLid = alloc(((prog.kernelCount + 1) as usize)) as u8*;
    let kUsesNumWg = alloc(((prog.kernelCount + 1) as usize)) as u8*;
    let kUsesSgId = alloc(((prog.kernelCount + 1) as usize)) as u8*;
    let kUsesSgSize = alloc(((prog.kernelCount + 1) as usize)) as u8*;
    let kUsesSgInvId = alloc(((prog.kernelCount + 1) as usize)) as u8*;

    for (let ki = 0; ki < prog.kernelCount; ki += 1) {
      let fn = kFns[ki] as MirFunc;
      kUsesGid[ki] = 0 as u8; kUsesWgId[ki] = 0 as u8; kUsesLid[ki] = 0 as u8;
      kUsesNumWg[ki] = 0 as u8; kUsesSgId[ki] = 0 as u8; kUsesSgSize[ki] = 0 as u8; kUsesSgInvId[ki] = 0 as u8;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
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
            if (bid == BUILTIN_THREAD_ID_X || bid == BUILTIN_THREAD_ID_Y || bid == BUILTIN_THREAD_ID_Z) { usesGid = true; kUsesGid[ki] = 1 as u8; }
            else if (bid == BUILTIN_WORKGROUP_ID_X || bid == BUILTIN_WORKGROUP_ID_Y || bid == BUILTIN_WORKGROUP_ID_Z) { usesWgId = true; kUsesWgId[ki] = 1 as u8; }
            else if (bid == BUILTIN_LOCAL_ID_X || bid == BUILTIN_LOCAL_ID_Y || bid == BUILTIN_LOCAL_ID_Z) { usesLid = true; kUsesLid[ki] = 1 as u8; }
            else if (bid == BUILTIN_NUM_WORKGROUPS_X || bid == BUILTIN_NUM_WORKGROUPS_Y || bid == BUILTIN_NUM_WORKGROUPS_Z) { usesNumWg = true; kUsesNumWg[ki] = 1 as u8; }
            else if (bid == BUILTIN_SUBGROUP_ID) { usesSgId = true; kUsesSgId[ki] = 1 as u8; }
            else if (bid == BUILTIN_SUBGROUP_SIZE) { usesSgSize = true; kUsesSgSize[ki] = 1 as u8; }
            else if (bid == BUILTIN_SUBGROUP_INVOCATION_ID) { usesSgInvId = true; kUsesSgInvId[ki] = 1 as u8; }
            else if (bid == BUILTIN_WORKGROUP_LOAD_F32 || bid == BUILTIN_WORKGROUP_STORE_F32) usesWgMem = true;
          }
          ii = fn.instNext[ii];
        }
      }
    }
    let usesSubgroup = usesSgId || usesSgSize || usesSgInvId || usesSgArith || usesSgShuffle || usesSgBallot;
    let usesF64 = false;
    let usesI64 = false;
    if (gSpvEnableF64 || gSpvEnableI64) {
      for (let ki = 0; ki < prog.kernelCount; ki += 1) {
        let sfn = kFns[ki] as MirFunc;
        let sm = kMasks[ki] as u8*;
        for (let v = 0; v < sfn.valCount; v += 1) {
          let vt = sfn.valTy[v];
          if (vt < 0 || vt >= mod.tyCount) continue;
          let vk = mod.tyKind[vt];
          if (gSpvEnableF64 && vk == MIR_TY_F64 && sm[v] != (1 as u8)) usesF64 = true;
          if (gSpvEnableI64 && vk == MIR_TY_INT && mod.tyBits[vt] == 64) usesI64 = true;
          if (vk == MIR_TY_PTR) {
            let et = mod.tyElem[vt];
            if (et >= 0 && et < mod.tyCount) {
              if (gSpvEnableF64 && mod.tyKind[et] == MIR_TY_F64) usesF64 = true;
              if (gSpvEnableI64 && mod.tyKind[et] == MIR_TY_INT && mod.tyBits[et] == 64) usesI64 = true;
            }
          }
        }
      }
      for (let di = 0; di < prog.deviceCount; di += 1) {
        let dfn = dFns[di] as MirFunc;
        let dm = dMasks[di] as u8*;
        for (let v = 0; v < dfn.valCount; v += 1) {
          let vt = dfn.valTy[v];
          if (vt < 0 || vt >= mod.tyCount) continue;
          let vk = mod.tyKind[vt];
          if (gSpvEnableF64 && vk == MIR_TY_F64 && dm[v] != (1 as u8)) usesF64 = true;
          if (gSpvEnableI64 && vk == MIR_TY_INT && mod.tyBits[vt] == 64) usesI64 = true;
        }
      }
    }

    // 2. Capabilities & ExtInstImport
    wOp(this.capBuf, 17, 2); w32(this.capBuf, 1); // OpCapability Shader
    if (usesF64) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 10); } // OpCapability Float64
    if (usesI64) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 11); } // OpCapability Int64
    if (usesSubgroup) {
      wOp(this.capBuf, 17, 2); w32(this.capBuf, 61); // GroupNonUniform
      if (usesSgArith) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 63); } // GroupNonUniformArithmetic
      if (usesSgBallot) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 64); } // GroupNonUniformBallot
      if (usesSgShuffle) { wOp(this.capBuf, 17, 2); w32(this.capBuf, 65); } // GroupNonUniformShuffle
    }
    this.idGlslExt = this.id();
    let glslLen = 12;
    wOp(this.extBuf, 11, 2 + strWordCount(glslLen));
    w32(this.extBuf, this.idGlslExt);
    wStrWords(this.extBuf, "GLSL.std.450" as usize, glslLen);

    // 3. Core Types
    this.tVoid = this.id(); wOp(this.typeBuf, 19, 2); w32(this.typeBuf, this.tVoid);
    this.tBool = this.id(); wOp(this.typeBuf, 20, 2); w32(this.typeBuf, this.tBool);
    this.tI32 = this.id(); wOp(this.typeBuf, 21, 4); w32(this.typeBuf, this.tI32); w32(this.typeBuf, 32); w32(this.typeBuf, 1);
    this.tU32 = this.id(); wOp(this.typeBuf, 21, 4); w32(this.typeBuf, this.tU32); w32(this.typeBuf, 32); w32(this.typeBuf, 0);
    this.tF32 = this.id(); wOp(this.typeBuf, 22, 3); w32(this.typeBuf, this.tF32); w32(this.typeBuf, 32);
    if (usesI64) {
      this.tI64 = this.id(); wOp(this.typeBuf, 21, 4); w32(this.typeBuf, this.tI64); w32(this.typeBuf, 64); w32(this.typeBuf, 1);
      this.tU64 = this.id(); wOp(this.typeBuf, 21, 4); w32(this.typeBuf, this.tU64); w32(this.typeBuf, 64); w32(this.typeBuf, 0);
    }
    if (usesF64) {
      this.tF64 = this.id(); wOp(this.typeBuf, 22, 3); w32(this.typeBuf, this.tF64); w32(this.typeBuf, 64);
    }
    this.tFnVoid = this.id(); wOp(this.typeBuf, 33, 3); w32(this.typeBuf, this.tFnVoid); w32(this.typeBuf, this.tVoid);

    this.tPtrFnBool = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnBool); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tBool);
    this.tPtrFnI32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnI32); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tI32);
    this.tPtrFnU32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnU32); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tU32);
    this.tPtrFnF32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnF32); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tF32);
    if (usesI64) {
      this.tPtrFnI64 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnI64); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tI64);
      this.tPtrFnU64 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnU64); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tU64);
    }
    if (usesF64) {
      this.tPtrFnF64 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrFnF64); w32(this.typeBuf, SC_FUNCTION); w32(this.typeBuf, this.tF64);
    }

    this.cTrue = this.id(); wOp(this.typeBuf, 41, 3); w32(this.typeBuf, this.tBool); w32(this.typeBuf, this.cTrue);
    this.cFalse = this.id(); wOp(this.typeBuf, 42, 3); w32(this.typeBuf, this.tBool); w32(this.typeBuf, this.cFalse);

    if (usesSgBallot) {
      this.tVec4U32 = this.id();
      wOp(this.typeBuf, 23, 4); w32(this.typeBuf, this.tVec4U32); w32(this.typeBuf, this.tU32); w32(this.typeBuf, 4);
    }

    // 4. Builtin Input Variables (shared across entry points; each entry lists only what it uses).
    if (usesGid || usesWgId || usesLid || usesNumWg) {
      this.tVec3U32 = this.id();
      wOp(this.typeBuf, 23, 4); w32(this.typeBuf, this.tVec3U32); w32(this.typeBuf, this.tU32); w32(this.typeBuf, 3);
      this.tPtrInputVec3U32 = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrInputVec3U32); w32(this.typeBuf, SC_INPUT); w32(this.typeBuf, this.tVec3U32);
      this.tPtrInputU32 = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrInputU32); w32(this.typeBuf, SC_INPUT); w32(this.typeBuf, this.tU32);
    }
    if (usesSgId || usesSgSize || usesSgInvId) {
      if (this.tPtrInputU32 == 0) {
        this.tPtrInputU32 = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrInputU32); w32(this.typeBuf, SC_INPUT); w32(this.typeBuf, this.tU32);
      }
    }
    if (usesGid) {
      this.idGidVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idGidVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idGidVar); w32(this.decBuf, 11); w32(this.decBuf, 28); // GlobalInvocationId
    }
    if (usesWgId) {
      this.idWgIdVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idWgIdVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idWgIdVar); w32(this.decBuf, 11); w32(this.decBuf, 26); // WorkgroupId
    }
    if (usesLid) {
      this.idLidVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idLidVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idLidVar); w32(this.decBuf, 11); w32(this.decBuf, 27); // LocalInvocationId
    }
    if (usesNumWg) {
      this.idNumWgVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputVec3U32); w32(this.varBuf, this.idNumWgVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idNumWgVar); w32(this.decBuf, 11); w32(this.decBuf, 24); // NumWorkgroups
    }
    if (usesSgId) {
      this.idSgIdVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputU32); w32(this.varBuf, this.idSgIdVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idSgIdVar); w32(this.decBuf, 11); w32(this.decBuf, 40); // SubgroupId
    }
    if (usesSgSize) {
      this.idSgSizeVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputU32); w32(this.varBuf, this.idSgSizeVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idSgSizeVar); w32(this.decBuf, 11); w32(this.decBuf, 36); // SubgroupSize
    }
    if (usesSgInvId) {
      this.idSgInvIdVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, this.tPtrInputU32); w32(this.varBuf, this.idSgInvIdVar); w32(this.varBuf, SC_INPUT);
      wOp(this.decBuf, 71, 4); w32(this.decBuf, this.idSgInvIdVar); w32(this.decBuf, 11); w32(this.decBuf, 41); // SubgroupLocalInvocationId
    }

    // 5. Typed/sized @shared Workgroup arrays & default _wg_f32 buffer.
    for (let si = 0; si < prog.sharedCount; si += 1) {
      let ek = prog.sharedElemKind[si];
      let sz = prog.sharedSizes[si];
      if (prog.sharedIsAtomic[si] != (0 as u8) && ek == 2) {
        failGpuEmit("[spirv-mir] " as u8*, "unsupported float atomic operation on @shared workgroup array" as u8*, 0 as u8*);
      }
      let elemSpvT = this.tF32 if ek == 2 else (this.tU32 if ek == 1 else this.tI32);
      if (ek == 2 && this.tPtrWgF32 == 0) {
        this.tPtrWgF32 = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrWgF32); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, this.tF32);
      } else if (ek == 1 && this.tPtrWgU32 == 0) {
        this.tPtrWgU32 = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrWgU32); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, this.tU32);
      } else if (ek == 0 && this.tPtrWgI32 == 0) {
        this.tPtrWgI32 = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrWgI32); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, this.tI32);
      }
      let cSz = this.cU32(sz);
      let wgArrT = this.id();
      wOp(this.typeBuf, 28, 4); w32(this.typeBuf, wgArrT); w32(this.typeBuf, elemSpvT); w32(this.typeBuf, cSz);
      let tPtrWgArr = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, tPtrWgArr); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, wgArrT);
      let varId = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, tPtrWgArr); w32(this.varBuf, varId); w32(this.varBuf, SC_WORKGROUP);
      this.sharedVarId[si] = varId;
    }

    if (usesWgMem) {
      if (this.tPtrWgF32 == 0) {
        this.tPtrWgF32 = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrWgF32); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, this.tF32);
      }
      let cSz = this.cU32(prog.maxWgF32);
      let wgArrT = this.id();
      wOp(this.typeBuf, 28, 4); w32(this.typeBuf, wgArrT); w32(this.typeBuf, this.tF32); w32(this.typeBuf, cSz);
      let tPtrWgArr = this.id();
      wOp(this.typeBuf, 32, 4); w32(this.typeBuf, tPtrWgArr); w32(this.typeBuf, SC_WORKGROUP); w32(this.typeBuf, wgArrT);
      this.idWgArrVar = this.id();
      wOp(this.varBuf, 59, 4); w32(this.varBuf, tPtrWgArr); w32(this.varBuf, this.idWgArrVar); w32(this.varBuf, SC_WORKGROUP);
    }

    // 6. Emit @device helper functions (callees before callers).
    for (let di = 0; di < prog.deviceCount; di += 1) {
      let modFnIdx = prog.deviceIds[di];
      let dfn = dFns[di] as MirFunc;
      let dcfg = dCfgs[di] as GpuCfgInfo;
      let dmask = dMasks[di] as u8*;
      this.resetForFunc(dfn, dcfg, dmask, true);

      let retVoid = dfn.retTy == TY_MIR_VOID || mod.tyKind[dfn.retTy] == MIR_TY_VOID;
      let retSpvT = this.tVoid if retVoid else this.spvTypeOf(dfn.retTy);
      let fnTyId = this.id();
      wOp(this.typeBuf, 33, 3 + dfn.paramCount); w32(this.typeBuf, fnTyId); w32(this.typeBuf, retSpvT);
      for (let p = 0; p < dfn.paramCount; p += 1) {
        w32(this.typeBuf, this.spvTypeOf(dfn.valTy[dfn.paramValStart + p]));
      }
      let fnSpvId = this.id();
      this.devFnIdByModIdx[modFnIdx] = fnSpvId;

      this.promoteSlotsAndScan();
      wOp(this.fnBuf, 54, 5); w32(this.fnBuf, retSpvT); w32(this.fnBuf, fnSpvId); w32(this.fnBuf, 0); w32(this.fnBuf, fnTyId);
      let pIds = alloc(((dfn.paramCount + 1) as usize) * 4) as i32*;
      for (let p = 0; p < dfn.paramCount; p += 1) {
        let pid = this.id();
        pIds[p] = pid;
        wOp(this.fnBuf, 55, 3); w32(this.fnBuf, this.spvTypeOf(dfn.valTy[dfn.paramValStart + p])); w32(this.fnBuf, pid); // OpFunctionParameter
      }
      let dEntry = this.id();
      this.startBlock(dEntry);
      this.allocFnLocals(false);
      for (let p = 0; p < dfn.paramCount; p += 1) {
        this.emitStoreVal(dfn.paramValStart + p, pIds[p]);
      }
      if (dfn.blkCount > 0) {
        this.emitRegion(0, -1, -1, -1, -1, 0, 0, 0, false);
      }
      if (this.blkOpen) this.emitRet();
      wOp(this.fnBuf, 56, 1); // OpFunctionEnd
    }

    // 7. Emit all @compute kernel entry points.
    let sbStructId = alloc(6 * 4) as i32*;
    let sbPtrStructId = alloc(6 * 4) as i32*;
    for (let k = 0; k < 6; k += 1) { sbStructId[k] = 0; sbPtrStructId[k] = 0; }
    let bindIdx = 0;
    let execModeBuf = new ByteBuffer(256);

    for (let ki = 0; ki < prog.kernelCount; ki += 1) {
      let fn = kFns[ki] as MirFunc;
      let cfg = kCfgs[ki] as GpuCfgInfo;
      let f64ConstOk = kMasks[ki] as u8*;
      this.resetForFunc(fn, cfg, f64ConstOk, false);
      let wgX = fn.wgSizeX if fn.wgSizeX > 0 else 64;
      let wgY = fn.wgSizeY if fn.wgSizeY > 0 else 1;
      let wgZ = fn.wgSizeZ if fn.wgSizeZ > 0 else 1;

      this.promoteSlotsAndScan();

      // StorageBuffer pointer params & Uniform scalar params for this kernel.
      for (let p = 0; p < fn.paramCount; p += 1) {
        let pv = fn.paramValStart + p;
        let pTy = fn.valTy[pv];
        if (mod.tyKind[pTy] == MIR_TY_PTR) {
          let eTy = mod.tyElem[pTy];
          let ek = 0;
          if (eTy >= 0 && eTy < mod.tyCount) {
            if (mod.tyKind[eTy] == MIR_TY_F64 && gSpvEnableF64) ek = 5;
            else if (mod.tyKind[eTy] == MIR_TY_INT && mod.tyBits[eTy] == 64 && gSpvEnableI64 && mod.tyLenOrRank[eTy] == 0) ek = 4;
            else if (mod.tyKind[eTy] == MIR_TY_INT && mod.tyBits[eTy] == 64 && gSpvEnableI64) ek = 3;
            else if (mod.tyKind[eTy] == MIR_TY_F32) ek = 2;
            else if (mod.tyKind[eTy] == MIR_TY_INT && mod.tyBits[eTy] == 32 && mod.tyLenOrRank[eTy] == 0) ek = 1;
            else if (mod.tyKind[eTy] == MIR_TY_INT && mod.tyBits[eTy] == 32) ek = 0;
            else failGpuEmit("[spirv-mir] " as u8*, "unsupported storage buffer element type (only f32/i32/u32 supported)" as u8*, 0 as u8*);
          } else {
            failGpuEmit("[spirv-mir] " as u8*, "invalid storage buffer element type" as u8*, 0 as u8*);
          }
          if (sbStructId[ek] == 0) {
            let elemSpvT = this.tF64 if ek == 5 else (
              this.tU64 if ek == 4 else (
                this.tI64 if ek == 3 else (
                  this.tF32 if ek == 2 else (this.tU32 if ek == 1 else this.tI32)
                )
              )
            );
            let stride = 8 if ek >= 3 else 4;
            let rArr = this.id();
            wOp(this.typeBuf, 29, 3); w32(this.typeBuf, rArr); w32(this.typeBuf, elemSpvT);
            wOp(this.decBuf, 71, 4); w32(this.decBuf, rArr); w32(this.decBuf, 6); w32(this.decBuf, stride); // ArrayStride 4 or 8
            let sId = this.id();
            wOp(this.typeBuf, 30, 3); w32(this.typeBuf, sId); w32(this.typeBuf, rArr);
            wOp(this.decBuf, 71, 3); w32(this.decBuf, sId); w32(this.decBuf, 2); // Block
            wOp(this.decBuf, 72, 5); w32(this.decBuf, sId); w32(this.decBuf, 0); w32(this.decBuf, 35); w32(this.decBuf, 0);
            let psId = this.id();
            wOp(this.typeBuf, 32, 4); w32(this.typeBuf, psId); w32(this.typeBuf, SC_STORAGE_BUFFER); w32(this.typeBuf, sId);
            let peId = this.id();
            wOp(this.typeBuf, 32, 4); w32(this.typeBuf, peId); w32(this.typeBuf, SC_STORAGE_BUFFER); w32(this.typeBuf, elemSpvT);
            sbStructId[ek] = sId;
            sbPtrStructId[ek] = psId;
            if (ek == 0) this.tPtrSbI32 = peId;
            else if (ek == 1) this.tPtrSbU32 = peId;
            else if (ek == 2) this.tPtrSbF32 = peId;
            else if (ek == 3) this.tPtrSbI64 = peId;
            else if (ek == 4) this.tPtrSbU64 = peId;
            else this.tPtrSbF64 = peId;
          }
          let vId = this.id();
          wOp(this.varBuf, 59, 4); w32(this.varBuf, sbPtrStructId[ek]); w32(this.varBuf, vId); w32(this.varBuf, SC_STORAGE_BUFFER);
          wOp(this.decBuf, 71, 4); w32(this.decBuf, vId); w32(this.decBuf, 34); w32(this.decBuf, 0);
          wOp(this.decBuf, 71, 4); w32(this.decBuf, vId); w32(this.decBuf, 33); w32(this.decBuf, bindIdx);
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
        let needUniI64 = false; let needUniU64 = false; let needUniF64 = false;
        wOp(this.typeBuf, 30, 2 + this.uniCount); w32(this.typeBuf, uStruct);
        let mIdx = 0;
        let uOff = 0;
        for (let p = 0; p < fn.paramCount; p += 1) {
          if (this.uniIdxByParam[p] < 0) continue;
          let kc = this.typeKindCode(fn.valTy[fn.paramValStart + p]);
          if (kc == 6) {
            if ((uOff & 7) != 0) uOff += 4;
            w32(this.typeBuf, this.tF64); needUniF64 = true;
            wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, uOff);
            uOff += 8;
          } else if (kc == 5) {
            if ((uOff & 7) != 0) uOff += 4;
            w32(this.typeBuf, this.tU64); needUniU64 = true;
            wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, uOff);
            uOff += 8;
          } else if (kc == 4) {
            if ((uOff & 7) != 0) uOff += 4;
            w32(this.typeBuf, this.tI64); needUniI64 = true;
            wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, uOff);
            uOff += 8;
          } else if (kc == 3) {
            w32(this.typeBuf, this.tF32); needUniF = true;
            wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, uOff);
            uOff += 4;
          } else if (kc == 2 || kc == 0) {
            w32(this.typeBuf, this.tU32); needUniU = true;
            wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, uOff);
            uOff += 4;
          } else {
            w32(this.typeBuf, this.tI32); needUniI = true;
            wOp(this.decBuf, 72, 5); w32(this.decBuf, uStruct); w32(this.decBuf, mIdx); w32(this.decBuf, 35); w32(this.decBuf, uOff);
            uOff += 4;
          }
          mIdx += 1;
        }
        wOp(this.decBuf, 71, 3); w32(this.decBuf, uStruct); w32(this.decBuf, 2);
        let uPtrS = this.id();
        wOp(this.typeBuf, 32, 4); w32(this.typeBuf, uPtrS); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, uStruct);
        if (needUniI && this.tPtrUniI32 == 0) { this.tPtrUniI32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniI32); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tI32); }
        if (needUniU && this.tPtrUniU32 == 0) { this.tPtrUniU32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniU32); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tU32); }
        if (needUniF && this.tPtrUniF32 == 0) { this.tPtrUniF32 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniF32); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tF32); }
        if (needUniI64 && this.tPtrUniI64 == 0) { this.tPtrUniI64 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniI64); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tI64); }
        if (needUniU64 && this.tPtrUniU64 == 0) { this.tPtrUniU64 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniU64); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tU64); }
        if (needUniF64 && this.tPtrUniF64 == 0) { this.tPtrUniF64 = this.id(); wOp(this.typeBuf, 32, 4); w32(this.typeBuf, this.tPtrUniF64); w32(this.typeBuf, SC_UNIFORM); w32(this.typeBuf, this.tF64); }
        this.uniVarId = this.id();
        wOp(this.varBuf, 59, 4); w32(this.varBuf, uPtrS); w32(this.varBuf, this.uniVarId); w32(this.varBuf, SC_UNIFORM);
        wOp(this.decBuf, 71, 4); w32(this.decBuf, this.uniVarId); w32(this.decBuf, 34); w32(this.decBuf, 0);
        wOp(this.decBuf, 71, 4); w32(this.decBuf, this.uniVarId); w32(this.decBuf, 33); w32(this.decBuf, bindIdx);
        bindIdx += 1;
      }

      // EntryPoint & ExecutionMode
      let mainId = this.id();
      let ifaceIds = alloc(16 * 4) as i32*;
      let ifaceCount = 0;
      if (kUsesGid[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idGidVar; ifaceCount += 1; }
      if (kUsesWgId[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idWgIdVar; ifaceCount += 1; }
      if (kUsesLid[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idLidVar; ifaceCount += 1; }
      if (kUsesNumWg[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idNumWgVar; ifaceCount += 1; }
      if (kUsesSgId[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idSgIdVar; ifaceCount += 1; }
      if (kUsesSgSize[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idSgSizeVar; ifaceCount += 1; }
      if (kUsesSgInvId[ki] != (0 as u8)) { ifaceIds[ifaceCount] = this.idSgInvIdVar; ifaceCount += 1; }

      let epNamePtr = fn.namePtr if fn.nameLen > 0 else ("main" as usize);
      let epNameLen = fn.nameLen if fn.nameLen > 0 else 4;
      wOp(this.epBuf, 15, 3 + strWordCount(epNameLen) + ifaceCount);
      w32(this.epBuf, 5); // GLCompute
      w32(this.epBuf, mainId);
      wStrWords(this.epBuf, epNamePtr, epNameLen);
      for (let i = 0; i < ifaceCount; i += 1) w32(this.epBuf, ifaceIds[i]);
      wOp(execModeBuf, 16, 6); // OpExecutionMode LocalSize
      w32(execModeBuf, mainId); w32(execModeBuf, 17);
      w32(execModeBuf, wgX); w32(execModeBuf, wgY); w32(execModeBuf, wgZ);

      // Function body
      let entryLbl = this.id();
      wOp(this.fnBuf, 54, 5); w32(this.fnBuf, this.tVoid); w32(this.fnBuf, mainId); w32(this.fnBuf, 0); w32(this.fnBuf, this.tFnVoid);
      this.startBlock(entryLbl);
      this.allocFnLocals(true);

      // Load uniform scalar params into entry locals.
      for (let p = 0; p < fn.paramCount; p += 1) {
        let uidx = this.uniIdxByParam[p];
        if (uidx < 0) continue;
        let pv = fn.paramValStart + p;
        let kc = this.typeKindCode(fn.valTy[pv]);
        let uPtrT = this.tPtrUniF64 if kc == 6 else (
          this.tPtrUniU64 if kc == 5 else (
            this.tPtrUniI64 if kc == 4 else (
              this.tPtrUniF32 if kc == 3 else (this.tPtrUniU32 if (kc == 2 || kc == 0) else this.tPtrUniI32)
            )
          )
        );
        let uElemT = this.tF64 if kc == 6 else (
          this.tU64 if kc == 5 else (
            this.tI64 if kc == 4 else (
              this.tF32 if kc == 3 else (this.tU32 if (kc == 2 || kc == 0) else this.tI32)
            )
          )
        );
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

      if (fn.blkCount > 0) {
        this.emitRegion(0, -1, -1, -1, -1, 0, 0, 0, false);
      }
      if (this.blkOpen) this.emitRet();
      wOp(this.fnBuf, 56, 1); // OpFunctionEnd
    }

    // 8. Assemble final SPIR-V binary in strict specification section order.
    let out = new ByteBuffer(4096);
    w32(out, SPV_MAGIC);
    w32(out, SPV_VER_1_3);
    w32(out, SPV_GEN);
    w32(out, this.nextId);
    w32(out, 0);

    out.writeBytes(this.capBuf.data, this.capBuf.len);
    out.writeBytes(this.extBuf.data, this.extBuf.len);
    wOp(out, 14, 3); w32(out, 0); w32(out, 1); // OpMemoryModel Logical GLSL450
    out.writeBytes(this.epBuf.data, this.epBuf.len);
    out.writeBytes(execModeBuf.data, execModeBuf.len);
    out.writeBytes(this.decBuf.data, this.decBuf.len);
    out.writeBytes(this.typeBuf.data, this.typeBuf.len);
    out.writeBytes(this.varBuf.data, this.varBuf.len);
    out.writeBytes(this.fnBuf.data, this.fnBuf.len);
    let _keepSc = SC_UNIFORM_CONST + CC_KERNEL;
    if (_keepSc < 0) return out;
    return out; }
  }
}

export function emitSpirvMir(mod: MirModule): ByteBuffer {
  let prog = collectGpuProgram(mod, "[spirv-mir] " as u8*);
  if (prog.kernelCount == 0) {
    let empty = new ByteBuffer(20);
    w32(empty, SPV_MAGIC);
    w32(empty, SPV_VER_1_3);
    w32(empty, SPV_GEN);
    w32(empty, 1);
    w32(empty, 0);
    return empty;
  }

  unsafe { let kFns = alloc((prog.kernelCount as usize) * 8) as usize*;
  let kCfgs = alloc((prog.kernelCount as usize) * 8) as usize*;
  let kMasks = alloc((prog.kernelCount as usize) * 8) as usize*;
  let dFns = alloc(((prog.deviceCount + 1) as usize) * 8) as usize*;
  let dCfgs = alloc(((prog.deviceCount + 1) as usize) * 8) as usize*;
  let dMasks = alloc(((prog.deviceCount + 1) as usize) * 8) as usize*;

  for (let di = 0; di < prog.deviceCount; di += 1) {
    let dfn = mod.getFunc(prog.deviceIds[di]);
    let dm = computeGpuF64ConstOkMask(mod, dfn);
    validateGpuTypesAndOpsEx(mod, dfn, "[spirv-mir] " as u8*, dm, gSpvEnableF64, gSpvEnableI64);
    let dcfg = analyzeGpuCfg(dfn);
    if (!dcfg.reducible) {
      failGpuEmit("[spirv-mir] " as u8*, "irreducible CFG is not supported in @device helper" as u8*, 0 as u8*);
    }
    dFns[di] = dfn as usize;
    dCfgs[di] = dcfg as usize;
    dMasks[di] = dm as usize;
  }

  for (let ki = 0; ki < prog.kernelCount; ki += 1) {
    let fn = mod.getFunc(prog.kernelIds[ki]);
    let f64ConstOk = computeGpuF64ConstOkMask(mod, fn);
    validateGpuTypesAndOpsEx(mod, fn, "[spirv-mir] " as u8*, f64ConstOk, gSpvEnableF64, gSpvEnableI64);
    let unifErr = new ByteBuffer(256);
    if (mirAnalyzeUniformity(mod, fn, unifErr) > 0) {
      unifErr.writeByte(0);
      diagError(unifErr.data as u8*);
      diagFlushStructured();
      exit(2);
    }
    let cfg = analyzeGpuCfg(fn);
    if (!cfg.reducible) {
      failGpuEmit("[spirv-mir] " as u8*, "irreducible CFG is not supported in GPU compute kernels" as u8*, 0 as u8*);
    }
    kFns[ki] = fn as usize;
    kCfgs[ki] = cfg as usize;
    kMasks[ki] = f64ConstOk as usize;
  }

  let em = new SpvMirEmitter(mod, prog);
  return em.emitModule(kFns, kCfgs, kMasks, dFns, dCfgs, dMasks); }
}
