// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA MIR -> WGSL Compute Shader Emitter.
// Emits clean WebGPU compute shaders directly from CC_KERNEL MirFunc IR with
// @group(0) storage/uniform bindings, workgroup shared memory, subgroup ops,
// and structured loop-switch CFG lowering. Zero generics.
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
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTOUI,
  CAST_FPTRUNC,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_UITOFP,
  CAST_ZEXT,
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

function bitsToF64W(bits: i64): f64 {
  let p = alloc(8) as i64*;
  p[0] = bits;
  return (p as f64*)[0];
}

function f64BitsToF32BitsW(bits: i64): u32 {
  let f: f32 = bitsToF64W(bits) as f32;
  let p = alloc(4) as f32*;
  p[0] = f;
  return (p as u32*)[0];
}

function selectKernelFn(mod: MirModule): i32 {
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

function wgslScalarType(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "i32" as u8*;
  let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return "bool" as u8*;
  if (k == MIR_TY_F32 || k == MIR_TY_F64) return "f32" as u8*;
  if (k == MIR_TY_INT && mod.tyLenOrRank[ty] == 0) return "u32" as u8*;
  return "i32" as u8*;
}

function wgslZeroExpr(mod: MirModule, ty: i32): u8* {
  if (ty <= 0 || ty >= mod.tyCount) return "0i" as u8*;
  let k = mod.tyKind[ty];
  if (k == MIR_TY_BOOL) return "false" as u8*;
  if (k == MIR_TY_F32 || k == MIR_TY_F64) return "0.0f" as u8*;
  if (k == MIR_TY_INT && mod.tyLenOrRank[ty] == 0) return "0u" as u8*;
  return "0i" as u8*;
}

function wgslBufElemType(mod: MirModule, ptrTy: i32): u8* {
  if (ptrTy >= 0 && ptrTy < mod.tyCount && mod.tyKind[ptrTy] == MIR_TY_PTR) {
    let e = mod.tyElem[ptrTy];
    if (e >= 0 && e < mod.tyCount) {
      let ek = mod.tyKind[e];
      if (ek == MIR_TY_F32 || ek == MIR_TY_F64) return "f32" as u8*;
      if (ek == MIR_TY_INT && mod.tyLenOrRank[e] == 0) return "u32" as u8*;
    }
  }
  return "i32" as u8*;
}

function wgslIsUnsigned(mod: MirModule, ty: i32): bool {
  return ty >= 0 && ty < mod.tyCount && mod.tyKind[ty] == MIR_TY_INT && mod.tyLenOrRank[ty] == 0;
}

function wgslIsFloat(mod: MirModule, ty: i32): bool {
  return ty >= 0 && ty < mod.tyCount && (mod.tyKind[ty] == MIR_TY_F32 || mod.tyKind[ty] == MIR_TY_F64);
}

class WgslMirWriter {
  out: ByteBuffer;
  mod: MirModule;
  fn: MirFunc;
  bufIdxByParam: i32*;
  uniformIdxByParam: i32*;
  ptrBufMap: i32*;
  ptrIdxMap: i32*;
  slotPromoted: i32*;
  indent: i32;

  constructor(out: ByteBuffer, mod: MirModule, fn: MirFunc) {
    this.out = out;
    this.mod = mod;
    this.fn = fn;
    let pc = fn.paramCount + 1;
    let vc = fn.valCount + 1;
    this.bufIdxByParam = alloc((pc as usize) * 4) as i32*;
    this.uniformIdxByParam = alloc((pc as usize) * 4) as i32*;
    for (let i = 0; i < pc; i += 1) {
      this.bufIdxByParam[i] = -1;
      this.uniformIdxByParam[i] = -1;
    }
    this.ptrBufMap = alloc((vc as usize) * 4) as i32*;
    this.ptrIdxMap = alloc((vc as usize) * 4) as i32*;
    this.slotPromoted = alloc((vc as usize) * 4) as i32*;
    for (let i = 0; i < vc; i += 1) {
      this.ptrBufMap[i] = -1;
      this.ptrIdxMap[i] = -1;
      this.slotPromoted[i] = 0;
    }
    this.indent = 0;
  }

  w(s: u8*): void { this.out.writeString(s); }
  wb(c: i32): void { this.out.writeByte(c as u8); }
  wi(v: i32): void { this.out.writeDecimalI32(v); }
  ind(): void {
    for (let i = 0; i < this.indent; i += 1) {
      this.w("  " as u8*);
    }
  }
  wHexU32(v: u32): void {
    this.w("0x" as u8*);
    let hex = "0123456789abcdef" as u8*;
    for (let s = 28; s >= 0; s -= 4) {
      this.wb(hex[((v >> (s as u32)) & (15 as u32)) as i32] as i32);
    }
    this.wb('u');
  }
  wVal(v: i32): void {
    this.w("_v" as u8*);
    this.wi(v);
  }
  wSlot(v: i32): void {
    this.w("_s" as u8*);
    this.wi(v);
  }
  wCast(srcV: i32, srcTy: i32, dstTy: i32): void {
    let mod = this.mod;
    let dk = mod.tyKind[dstTy];
    let sk = mod.tyKind[srcTy];
    if (dk == sk && (dk != MIR_TY_INT || mod.tyLenOrRank[dstTy] == mod.tyLenOrRank[srcTy])) {
      this.wVal(srcV);
      return;
    }
    if (dk == MIR_TY_BOOL) {
      if (sk == MIR_TY_BOOL) this.wVal(srcV);
      else if (sk == MIR_TY_F32 || sk == MIR_TY_F64) {
        this.w("(" as u8*); this.wVal(srcV); this.w(" != 0.0f)" as u8*);
      } else {
        this.w("(" as u8*); this.wVal(srcV); this.w(" != " as u8*);
        this.w("0u)" as u8* if wgslIsUnsigned(mod, srcTy) else "0i)" as u8*);
      }
      return;
    }
    this.w(wgslScalarType(mod, dstTy));
    this.w("(" as u8*);
    this.wVal(srcV);
    this.w(")" as u8*);
  }

  private emitEdgeCopies(targetBlk: i32, argStart: i32, argCount: i32): void {
    let fn = this.fn;
    if (argCount <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
    let pStart = fn.blkParamStart[targetBlk];
    let pCount = fn.blkParamCount[targetBlk];
    let n = argCount if argCount < pCount else pCount;
    if (n <= 0) return;
    if (n == 1) {
      this.ind();
      this.wVal(fn.argPool[pStart]);
      this.w(" = " as u8*);
      this.wVal(fn.argPool[argStart]);
      this.w(";\n" as u8*);
      return;
    }
    for (let i = 0; i < n; i += 1) {
      let src = fn.argPool[argStart + i];
      let dst = fn.argPool[pStart + i];
      this.ind();
      this.w("let _pc_" as u8*); this.wi(i); this.w(": " as u8*);
      this.w(wgslScalarType(this.mod, fn.valTy[dst]));
      this.w(" = " as u8*); this.wVal(src); this.w(";\n" as u8*);
    }
    for (let i = 0; i < n; i += 1) {
      let dst = fn.argPool[pStart + i];
      this.ind();
      this.wVal(dst); this.w(" = _pc_" as u8*); this.wi(i); this.w(";\n" as u8*);
    }
  }

  private emitInst(ii: i32): void {
    let mod = this.mod;
    let fn = this.fn;
    let op = fn.instOp[ii] as i32;
    let ty = fn.instTy[ii];
    let dst = fn.instDstVal[ii];
    let ex = fn.instExtra[ii];
    let imm = fn.instImm64[ii];
    let ac = fn.instArgCount[ii] as i32;
    let ast = fn.instArgStart[ii];
    let hasDst = dst >= 0 && ty != TY_MIR_VOID && mod.tyKind[ty] != MIR_TY_VOID;

    switch (op) {
      case MIR_OP_NOP:
      case MIR_OP_STACK_SLOT: {
        return;
      }
      case MIR_OP_STACK_LOAD: {
        let sl = fn.argPool[ast];
        if (hasDst && sl >= 0 && sl < fn.valCount && this.slotPromoted[sl] == 1) {
          this.ind(); this.wVal(dst); this.w(" = " as u8*); this.wSlot(sl); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_STACK_STORE: {
        let sl = fn.argPool[ast];
        let val = fn.argPool[ast + 1];
        if (sl >= 0 && sl < fn.valCount && this.slotPromoted[sl] == 1) {
          this.ind(); this.wSlot(sl); this.w(" = " as u8*); this.wVal(val); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_CONST_INT: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (wgslIsUnsigned(mod, ty)) {
          let uv = imm as i32;
          this.wHexU32(uv as u32);
        } else {
          let iv = imm as i32;
          if (iv == -2147483648) this.w("(-2147483647i - 1i)" as u8*);
          else { this.wi(iv); this.wb('i'); }
        }
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CONST_FLOAT: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        let fb = f64BitsToF32BitsW(imm);
        if (fb == (0 as u32)) this.w("0.0f" as u8*);
        else {
          this.w("bitcast<f32>(" as u8*);
          this.wHexU32(fb);
          this.w(")" as u8*);
        }
        this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CONST_BOOL: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst);
        this.w(" = true;\n" as u8* if imm != (0 as i64) else " = false;\n" as u8*);
        return;
      }
      case MIR_OP_CONST_NULL: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = 0i;\n" as u8*);
        return;
      }
      case MIR_OP_COPY: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_SELECT:
      case MIR_OP_SELECT_CT: {
        if (!hasDst || ac < 3) return;
        this.ind(); this.wVal(dst); this.w(" = select(" as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_INDEX_ADDR: {
        if (ac >= 2 && dst >= 0 && dst < fn.valCount) {
          let base = fn.argPool[ast];
          let idx = fn.argPool[ast + 1];
          if (base >= 0 && base < fn.valCount && this.ptrBufMap[base] >= 0) {
            this.ptrBufMap[dst] = this.ptrBufMap[base];
            this.ptrIdxMap[dst] = idx;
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
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (bIdx >= 0) {
          this.w("_buf_" as u8*); this.wi(bIdx); this.w("[" as u8*);
          if (iVal >= 0) this.wVal(iVal);
          else this.w("0" as u8*);
          this.w("];\n" as u8*);
        } else {
          this.w(wgslZeroExpr(mod, ty)); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_STORE:
      case MIR_OP_ND_STORE: {
        if (ac < 2) return;
        let ptrV = fn.argPool[ast];
        let valV = fn.argPool[ast + 1];
        let bIdx = this.ptrBufMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        let iVal = this.ptrIdxMap[ptrV] if (ptrV >= 0 && ptrV < fn.valCount) else -1;
        if (bIdx >= 0) {
          this.ind(); this.w("_buf_" as u8*); this.wi(bIdx); this.w("[" as u8*);
          if (iVal >= 0) this.wVal(iVal);
          else this.w("0" as u8*);
          this.w("] = " as u8*); this.wVal(valV); this.w(";\n" as u8*);
        }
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
        let a0 = fn.argPool[ast];
        let a1 = fn.argPool[ast + 1];
        let opStr = " + " as u8*;
        if (op == MIR_OP_SUB) opStr = " - " as u8*;
        else if (op == MIR_OP_MUL) opStr = " * " as u8*;
        else if (op == MIR_OP_SDIV || op == MIR_OP_UDIV) opStr = " / " as u8*;
        else if (op == MIR_OP_SREM || op == MIR_OP_UREM) opStr = " % " as u8*;
        else if (op == MIR_OP_AND) opStr = " & " as u8*;
        else if (op == MIR_OP_OR) opStr = " | " as u8*;
        else if (op == MIR_OP_XOR) opStr = " ^ " as u8*;
        else if (op == MIR_OP_SHL) opStr = " << " as u8*;
        else if (op == MIR_OP_ASHR || op == MIR_OP_LSHR) opStr = " >> " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (op == MIR_OP_SHL || op == MIR_OP_ASHR || op == MIR_OP_LSHR) {
          if (op == MIR_OP_LSHR && !wgslIsUnsigned(mod, ty)) {
            this.w("i32(u32(" as u8*); this.wVal(a0); this.w(") >> u32(" as u8*); this.wVal(a1); this.w("));\n" as u8*);
          } else {
            this.wVal(a0); this.w(opStr); this.w("u32(" as u8*); this.wVal(a1); this.w(");\n" as u8*);
          }
        } else if ((op == MIR_OP_UDIV || op == MIR_OP_UREM) && !wgslIsUnsigned(mod, ty)) {
          this.w("i32(u32(" as u8*); this.wVal(a0); this.w(")" as u8*);
          this.w(opStr); this.w("u32(" as u8*); this.wVal(a1); this.w("));\n" as u8*);
        } else {
          this.wVal(a0); this.w(opStr); this.wVal(a1); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_FADD:
      case MIR_OP_FSUB:
      case MIR_OP_FMUL:
      case MIR_OP_FDIV:
      case MIR_OP_FREM: {
        if (!hasDst || ac < 2) return;
        let opStr = " + " as u8*;
        if (op == MIR_OP_FSUB) opStr = " - " as u8*;
        else if (op == MIR_OP_FMUL) opStr = " * " as u8*;
        else if (op == MIR_OP_FDIV) opStr = " / " as u8*;
        else if (op == MIR_OP_FREM) opStr = " % " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        this.wVal(fn.argPool[ast]); this.w(opStr); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_FMA: {
        if (!hasDst || ac < 3) return;
        this.ind(); this.wVal(dst); this.w(" = fma(" as u8*);
        this.wVal(fn.argPool[ast]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 1]); this.w(", " as u8*);
        this.wVal(fn.argPool[ast + 2]); this.w(");\n" as u8*);
        return;
      }
      case MIR_OP_NEG:
      case MIR_OP_FNEG: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = -" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_BITNOT: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = ~" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_LNOT: {
        if (!hasDst || ac < 1) return;
        this.ind(); this.wVal(dst); this.w(" = !" as u8*); this.wVal(fn.argPool[ast]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_ICMP: {
        if (!hasDst || ac < 2) return;
        let a0 = fn.argPool[ast];
        let a1 = fn.argPool[ast + 1];
        let isU = ex >= MIR_CC_ULT && ex <= MIR_CC_UGE;
        let cs = " == " as u8*;
        if (ex == MIR_CC_NE) cs = " != " as u8*;
        else if (ex == MIR_CC_SLT || ex == MIR_CC_ULT) cs = " < " as u8*;
        else if (ex == MIR_CC_SLE || ex == MIR_CC_ULE) cs = " <= " as u8*;
        else if (ex == MIR_CC_SGT || ex == MIR_CC_UGT) cs = " > " as u8*;
        else if (ex == MIR_CC_SGE || ex == MIR_CC_UGE) cs = " >= " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (isU && !wgslIsUnsigned(mod, fn.valTy[a0])) {
          this.w("u32(" as u8*); this.wVal(a0); this.w(")" as u8*);
          this.w(cs);
          this.w("u32(" as u8*); this.wVal(a1); this.w(");\n" as u8*);
        } else {
          this.wVal(a0); this.w(cs); this.wVal(a1); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_FCMP: {
        if (!hasDst || ac < 2) return;
        let cs = " == " as u8*;
        if (ex == MIR_CC_NE) cs = " != " as u8*;
        else if (ex == MIR_CC_SLT || ex == MIR_CC_ULT) cs = " < " as u8*;
        else if (ex == MIR_CC_SLE || ex == MIR_CC_ULE) cs = " <= " as u8*;
        else if (ex == MIR_CC_SGT || ex == MIR_CC_UGT) cs = " > " as u8*;
        else if (ex == MIR_CC_SGE || ex == MIR_CC_UGE) cs = " >= " as u8*;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        this.wVal(fn.argPool[ast]); this.w(cs); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
        return;
      }
      case MIR_OP_CAST: {
        if (!hasDst || ac < 1) return;
        let srcV = fn.argPool[ast];
        let srcTy = fn.valTy[srcV];
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (ex == CAST_BITCAST) {
          this.w("bitcast<" as u8*); this.w(wgslScalarType(mod, ty)); this.w(">(" as u8*);
          this.wVal(srcV); this.w(");\n" as u8*);
        } else {
          let _keep = CAST_FPEXT + CAST_FPTOSI + CAST_FPTOUI + CAST_FPTRUNC + CAST_SEXT + CAST_SITOFP + CAST_TRUNC + CAST_UITOFP + CAST_ZEXT;
          if (_keep < 0) return;
          this.wCast(srcV, srcTy, ty);
          this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_BARRIER: {
        this.ind(); this.w("workgroupBarrier();\n" as u8*);
        return;
      }
      case MIR_OP_SUBGROUP_OP: {
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (ex == SG_REDUCE_ADD_F32 && ac >= 1) {
          this.w("subgroupAdd(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        } else if (ex == SG_REDUCE_MIN_F32 && ac >= 1) {
          this.w("subgroupMin(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        } else if (ex == SG_REDUCE_MAX_F32 && ac >= 1) {
          this.w("subgroupMax(" as u8*); this.wVal(fn.argPool[ast]); this.w(");\n" as u8*);
        } else if (ex == SG_SHUFFLE_F32 && ac >= 2) {
          this.w("subgroupShuffle(" as u8*); this.wVal(fn.argPool[ast]);
          this.w(", u32(" as u8*); this.wVal(fn.argPool[ast + 1]); this.w("));\n" as u8*);
        } else if (ex == SG_BALLOT && ac >= 1) {
          let p0 = fn.argPool[ast];
          this.w("i32(subgroupBallot(" as u8*);
          if (fn.valTy[p0] == TY_MIR_BOOL) this.wVal(p0);
          else { this.wVal(p0); this.w(" != 0i" as u8*); }
          this.w(").x);\n" as u8*);
        } else {
          this.w(wgslZeroExpr(mod, ty)); this.w(";\n" as u8*);
        }
        return;
      }
      case MIR_OP_BUILTIN: {
        if (ex == BUILTIN_WORKGROUP_STORE_F32 && ac >= 2) {
          this.ind(); this.w("_wg_f32[" as u8*); this.wVal(fn.argPool[ast]);
          this.w("] = " as u8*); this.wVal(fn.argPool[ast + 1]); this.w(";\n" as u8*);
          return;
        }
        if (!hasDst) return;
        this.ind(); this.wVal(dst); this.w(" = " as u8*);
        if (ex == BUILTIN_THREAD_ID_X) this.w("i32(_gid.x);\n" as u8*);
        else if (ex == BUILTIN_THREAD_ID_Y) this.w("i32(_gid.y);\n" as u8*);
        else if (ex == BUILTIN_THREAD_ID_Z) this.w("i32(_gid.z);\n" as u8*);
        else if (ex == BUILTIN_WORKGROUP_ID_X) this.w("i32(_wgid.x);\n" as u8*);
        else if (ex == BUILTIN_LOCAL_ID_X) this.w("i32(_lid.x);\n" as u8*);
        else if (ex == BUILTIN_SUBGROUP_ID) this.w("i32(_sgid);\n" as u8*);
        else if (ex == BUILTIN_WORKGROUP_LOAD_F32 && ac >= 1) {
          this.w("_wg_f32[" as u8*); this.wVal(fn.argPool[ast]); this.w("];\n" as u8*);
        } else {
          this.w(wgslZeroExpr(mod, ty)); this.w(";\n" as u8*);
        }
        return;
      }
      default: {
        if (hasDst) {
          this.ind(); this.wVal(dst); this.w(" = " as u8*); this.w(wgslZeroExpr(mod, ty)); this.w(";\n" as u8*);
        }
        return;
      }
    }
  }

  emit(): void {
    let mod = this.mod;
    let fn = this.fn;
    let wgX = fn.wgSizeX if fn.wgSizeX > 0 else 64;
    let wgY = fn.wgSizeY if fn.wgSizeY > 0 else 1;
    let wgZ = fn.wgSizeZ if fn.wgSizeZ > 0 else 1;

    // 1. Scan required WGSL features and builtins.
    let usesSubgroup = false;
    let usesSgId = false;
    let usesWorkgroupMem = false;
    let usesGid = false;
    let usesWgId = false;
    let usesLid = false;
    let vc = fn.valCount;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        if (op == MIR_OP_SUBGROUP_OP) {
          usesSubgroup = true;
        } else if (op == MIR_OP_BUILTIN) {
          let bid = fn.instExtra[ii];
          if (bid == BUILTIN_SUBGROUP_ID) { usesSubgroup = true; usesSgId = true; }
          else if (bid == BUILTIN_THREAD_ID_X || bid == BUILTIN_THREAD_ID_Y || bid == BUILTIN_THREAD_ID_Z) usesGid = true;
          else if (bid == BUILTIN_WORKGROUP_ID_X) usesWgId = true;
          else if (bid == BUILTIN_LOCAL_ID_X) usesLid = true;
          else if (bid == BUILTIN_WORKGROUP_LOAD_F32 || bid == BUILTIN_WORKGROUP_STORE_F32) usesWorkgroupMem = true;
        } else if (op == MIR_OP_STACK_SLOT && fn.instImm64[ii] == (0 as i64) && fn.instExtra[ii] == 0) {
          let dst = fn.instDstVal[ii];
          if (dst >= 0 && dst < vc) this.slotPromoted[dst] = 1;
        }
        ii = fn.instNext[ii];
      }
    }
    // Validate promoted slots only used by non-volatile stack.load/store.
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

    // 2. Header & bindings.
    this.w("// Generated by ModelScript MIR->WGSL backend (wgsl-mir.ms)\n" as u8*);
    if (usesSubgroup) this.w("enable subgroups;\n" as u8*);
    this.w("\n" as u8*);

    let bindIdx = 0;
    let uniformCount = 0;
    for (let p = 0; p < fn.paramCount; p += 1) {
      let pv = fn.paramValStart + p;
      let pTy = fn.valTy[pv];
      if (mod.tyKind[pTy] == MIR_TY_PTR) {
        this.bufIdxByParam[p] = bindIdx;
        this.ptrBufMap[pv] = bindIdx;
        this.ptrIdxMap[pv] = -1;
        this.w("@group(0) @binding(" as u8*); this.wi(bindIdx);
        this.w(") var<storage, read_write> _buf_" as u8*); this.wi(bindIdx);
        this.w(": array<" as u8*); this.w(wgslBufElemType(mod, pTy)); this.w(">;\n" as u8*);
        bindIdx += 1;
      } else {
        this.uniformIdxByParam[p] = uniformCount;
        uniformCount += 1;
      }
    }

    if (uniformCount > 0) {
      this.w("\nstruct _MsParams {\n" as u8*);
      for (let p = 0; p < fn.paramCount; p += 1) {
        let uidx = this.uniformIdxByParam[p];
        if (uidx < 0) continue;
        let pTy = fn.valTy[fn.paramValStart + p];
        this.w("  _p" as u8*); this.wi(uidx); this.w(": " as u8*);
        this.w("u32" as u8* if pTy == TY_MIR_BOOL else wgslScalarType(mod, pTy));
        this.w(",\n" as u8*);
      }
      this.w("};\n@group(0) @binding(" as u8*); this.wi(bindIdx);
      this.w(") var<uniform> _params: _MsParams;\n" as u8*);
    }

    if (usesWorkgroupMem) {
      this.w("\nvar<workgroup> _wg_f32: array<f32, 256>;\n" as u8*);
    }

    // 3. Entry signature.
    this.w("\n@compute @workgroup_size(" as u8*);
    this.wi(wgX); this.w(", " as u8*); this.wi(wgY); this.w(", " as u8*); this.wi(wgZ);
    this.w(")\nfn " as u8*);
    if (fn.nameLen > 0) {
      this.out.writeBytes(fn.namePtr as u8*, fn.nameLen);
    } else {
      this.w("main" as u8*);
    }
    this.w("(" as u8*);
    let firstArg = true;
    if (usesGid) {
      this.w("@builtin(global_invocation_id) _gid: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesWgId) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(workgroup_id) _wgid: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesLid) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(local_invocation_id) _lid: vec3<u32>" as u8*);
      firstArg = false;
    }
    if (usesSgId) {
      if (!firstArg) this.w(", " as u8*);
      this.w("@builtin(subgroup_id) _sgid: u32" as u8*);
    }
    this.w(") {\n" as u8*);
    this.indent = 1;

    // 4. Declare locals for uniform params, block params, SSA values, and promoted slots.
    let declared = alloc(((vc + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= vc; i += 1) declared[i] = 0;

    for (let p = 0; p < fn.paramCount; p += 1) {
      let uidx = this.uniformIdxByParam[p];
      if (uidx < 0) continue;
      let pv = fn.paramValStart + p;
      let pTy = fn.valTy[pv];
      declared[pv] = 1;
      this.ind(); this.w("var " as u8*); this.wVal(pv); this.w(": " as u8*);
      this.w(wgslScalarType(mod, pTy)); this.w(" = " as u8*);
      if (pTy == TY_MIR_BOOL) {
        this.w("(_params._p" as u8*); this.wi(uidx); this.w(" != 0u);\n" as u8*);
      } else {
        this.w("_params._p" as u8*); this.wi(uidx); this.w(";\n" as u8*);
      }
    }

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let bps = fn.blkParamStart[bi];
      let bpc = fn.blkParamCount[bi];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < vc && declared[pv] == 0 && fn.valTy[pv] != TY_MIR_VOID && mod.tyKind[fn.valTy[pv]] != MIR_TY_PTR) {
          declared[pv] = 1;
          this.ind(); this.w("var " as u8*); this.wVal(pv); this.w(": " as u8*);
          this.w(wgslScalarType(mod, fn.valTy[pv])); this.w(" = " as u8*);
          this.w(wgslZeroExpr(mod, fn.valTy[pv])); this.w(";\n" as u8*);
        }
      }
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc && declared[dst] == 0) {
          if (this.slotPromoted[dst] == 1) {
            declared[dst] = 1;
            let pTy = fn.valTy[dst];
            let eTy = mod.tyElem[pTy] if (pTy >= 0 && pTy < mod.tyCount && mod.tyKind[pTy] == MIR_TY_PTR) else TY_MIR_I32;
            this.ind(); this.w("var " as u8*); this.wSlot(dst); this.w(": " as u8*);
            this.w(wgslScalarType(mod, eTy)); this.w(" = " as u8*);
            this.w(wgslZeroExpr(mod, eTy)); this.w(";\n" as u8*);
          } else if (op != MIR_OP_INDEX_ADDR && op != MIR_OP_STACK_SLOT && fn.valTy[dst] != TY_MIR_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_VOID && mod.tyKind[fn.valTy[dst]] != MIR_TY_PTR) {
            declared[dst] = 1;
            this.ind(); this.w("var " as u8*); this.wVal(dst); this.w(": " as u8*);
            this.w(wgslScalarType(mod, fn.valTy[dst])); this.w(" = " as u8*);
            this.w(wgslZeroExpr(mod, fn.valTy[dst])); this.w(";\n" as u8*);
          }
        }
        ii = fn.instNext[ii];
      }
    }

    // 5. Emit body (single-block fast path or loop-switch dispatcher).
    let isSingle = fn.blkCount == 1 && (fn.blkTermOp[0] == TERM_RET || fn.blkTermOp[0] == TERM_UNREACHABLE);
    if (isSingle) {
      let ii = fn.blkFirstInst[0];
      while (ii >= 0) {
        this.emitInst(ii);
        ii = fn.instNext[ii];
      }
    } else if (fn.blkCount > 0) {
      this.ind(); this.w("var _pc: i32 = 0i;\n" as u8*);
      this.ind(); this.w("loop {\n" as u8*);
      this.indent += 1;
      this.ind(); this.w("switch (_pc) {\n" as u8*);
      this.indent += 1;
      for (let bi = 0; bi < fn.blkCount; bi += 1) {
        this.ind(); this.w("case " as u8*); this.wi(bi); this.w("i: {\n" as u8*);
        this.indent += 1;
        let ii = fn.blkFirstInst[bi];
        while (ii >= 0) {
          this.emitInst(ii);
          ii = fn.instNext[ii];
        }
        let top = fn.blkTermOp[bi];
        if (top == TERM_JMP) {
          let s0 = fn.blkSucc0[bi];
          this.emitEdgeCopies(s0, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
          this.ind(); this.w("_pc = " as u8*); this.wi(s0); this.w("i;\n" as u8*);
        } else if (top == TERM_BR) {
          this.ind(); this.w("if (" as u8*); this.wVal(fn.blkCondVal[bi]); this.w(") {\n" as u8*);
          this.indent += 1;
          this.emitEdgeCopies(fn.blkSucc0[bi], fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
          this.ind(); this.w("_pc = " as u8*); this.wi(fn.blkSucc0[bi]); this.w("i;\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("} else {\n" as u8*);
          this.indent += 1;
          this.emitEdgeCopies(fn.blkSucc1[bi], fn.blkArg1Start[bi], fn.blkArg1Count[bi]);
          this.ind(); this.w("_pc = " as u8*); this.wi(fn.blkSucc1[bi]); this.w("i;\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        } else if (top == TERM_SWITCH) {
          let cv = fn.blkCondVal[bi];
          let swS = fn.blkSwitchStart[bi];
          let swC = fn.blkSwitchCount[bi];
          this.ind(); this.w("switch (" as u8*); this.wVal(cv); this.w(") {\n" as u8*);
          this.indent += 1;
          for (let k = 0; k < swC; k += 1) {
            this.ind(); this.w("case " as u8*); this.wi(fn.switchVals[swS + k] as i32);
            this.w("i: { _pc = " as u8*); this.wi(fn.switchTargets[swS + k]); this.w("i; }\n" as u8*);
          }
          this.ind(); this.w("default: { _pc = " as u8*); this.wi(fn.blkSucc0[bi]); this.w("i; }\n" as u8*);
          this.indent -= 1;
          this.ind(); this.w("}\n" as u8*);
        } else if (top == TERM_RET || top == TERM_UNREACHABLE) {
          this.ind(); this.w("return;\n" as u8*);
        }
        this.indent -= 1;
        this.ind(); this.w("}\n" as u8*);
      }
      this.ind(); this.w("default: { return; }\n" as u8*);
      this.indent -= 1;
      this.ind(); this.w("}\n" as u8*);
      this.indent -= 1;
      this.ind(); this.w("}\n" as u8*);
    }

    this.w("}\n" as u8*);
  }
}

export function emitWgslMir(mod: MirModule): ByteBuffer {
  let out = new ByteBuffer(4096);
  let kIdx = selectKernelFn(mod);
  if (kIdx < 0) {
    out.writeString("// No kernel function found.\n" as u8*);
    return out;
  }
  let w = new WgslMirWriter(out, mod, mod.getFunc(kIdx));
  w.emit();
  return out;
}
