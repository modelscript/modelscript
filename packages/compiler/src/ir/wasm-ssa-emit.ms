// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM + v128 SIMD Emitter for Flat Struct-of-Arrays (SoA) SSA IR.
import { alloc, sliceEq } from "../../stage0/arena";
import {
  StrEntry,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_VOID,
  isPtrType,
} from "../../stage0/checker";
import {
  EmitState,
  emitByte,
  emitF32,
  emitF64,
  emitI32,
  emitI64,
  emitU32,
  wasmValType,
} from "../../stage0/wasm-emitter";
import {
  BUILTIN_HOST_EPRINT,
  BUILTIN_HOST_EXIT,
  BUILTIN_HOST_PRINT,
  BUILTIN_HOST_TIME_NS,
  CC_EQ,
  CC_GE,
  CC_GT,
  CC_LE,
  CC_LT,
  CC_NE,
  IF_DEAD,
  OP_ADD,
  OP_AND,
  OP_ASHR,
  OP_BLK_PARAM,
  OP_CALL,
  OP_CMP,
  OP_CONST_F64,
  OP_CONST_I64,
  OP_COPY,
  OP_FADD,
  OP_FCMP,
  OP_FDIV,
  OP_FMA,
  OP_FMUL,
  OP_FNEG,
  OP_FSUB,
  OP_FTOI,
  OP_ITOF,
  OP_LOAD,
  OP_LOAD_GLOBAL,
  OP_LNOT,
  OP_MUL,
  OP_NEG,
  OP_NOP,
  OP_NOT,
  OP_OR,
  OP_PARAM,
  OP_SDIV,
  OP_SELECT,
  OP_SEXT,
  OP_SHL,
  OP_SREM,
  OP_STORE,
  OP_STORE_GLOBAL,
  OP_STR_ADDR,
  OP_SUB,
  OP_VEC_ADD,
  OP_VEC_FMA,
  OP_VEC_HADD,
  OP_VEC_LOAD,
  OP_VEC_MAX,
  OP_VEC_MIN,
  OP_VEC_MUL,
  OP_VEC_SPLAT,
  OP_VEC_STORE,
  OP_VEC_SUB,
  OP_XOR,
  SsaBlock,
  SsaFunc,
  SsaInst,
  TERM_BR,
  TERM_JMP,
  TERM_NONE,
  TERM_RET,
  TERM_UNREACHABLE,
  VF_VEC2,
  ssaBlockPtr,
  ssaComputeRpoAndPreds,
  ssaInstPtr,
} from "./ssa-ir";

const WASM_I32: i32 = 0x7f;
const WASM_I64: i32 = 0x7e;
const WASM_F32: i32 = 0x7d;
const WASM_F64: i32 = 0x7c;
const WASM_V128: i32 = 0x7b;

struct WasmSsaCtx {
  st: EmitState;
  b: usize;
  f: SsaFunc;
  valLocal: ptr<i32>;
  valWasmTy: ptr<i32>;
  pcLocal: i32;
  firstStrPtr: usize;
  hostPrintIdx: i32;
  hostEprintIdx: i32;
  hostExitIdx: i32;
  hostTimeNsIdx: i32;
  scratch8: usize;
}

@unsafe
function isUnsignedSsaType(ty: i32): bool {
  return (
    ty == TY_U8 ||
    ty == TY_U16 ||
    ty == TY_U32 ||
    ty == TY_U64 ||
    ty == TY_USIZE ||
    ty == TY_BOOL ||
    isPtrType(ty) ||
    ty >= TY_STRUCT_BASE
  );
}

@unsafe
function ssaValWasmType(f: SsaFunc, v: i32): i32 {
  if (v < 0 || v >= f.valCount) return WASM_I32;
  if ((f.valFlagsPtr[v] & VF_VEC2) != 0) return WASM_V128;
  return wasmValType(f.valTypePtr[v]);
}

@unsafe
function resolveStrOffset(firstStrPtr: usize, strPtr: usize, strLen: i32): i32 {
  let cur: usize = firstStrPtr;
  while (cur != 0) {
    let s: StrEntry = cur as StrEntry;
    if (s.len == strLen && (s.ptr == strPtr || (s.ptr != 0 && strPtr != 0 && sliceEq(s.ptr, s.len, strPtr, strLen)))) {
      return s.offset;
    }
    cur = s.next;
  }
  return -1;
}

@unsafe
function resolveBuiltinFnIdx(
  fnIdx: i32,
  hostPrintIdx: i32,
  hostEprintIdx: i32,
  hostExitIdx: i32,
  hostTimeNsIdx: i32
): i32 {
  if (fnIdx == BUILTIN_HOST_PRINT) return hostPrintIdx;
  if (fnIdx == BUILTIN_HOST_EPRINT) return hostEprintIdx;
  if (fnIdx == BUILTIN_HOST_EXIT) return hostExitIdx;
  if (fnIdx == BUILTIN_HOST_TIME_NS) return hostTimeNsIdx;
  return -1;
}

// ---------- 1. Eligibility Pre-Check ----------

@unsafe
function isSupportedWasmSsaOp(op: i32): bool {
  if (
    op == OP_NOP ||
    op == OP_CONST_I64 ||
    op == OP_CONST_F64 ||
    op == OP_STR_ADDR ||
    op == OP_PARAM ||
    op == OP_BLK_PARAM ||
    op == OP_COPY
  ) {
    return true;
  }
  if (op >= OP_ADD && op <= OP_LNOT) return true;
  if (op >= OP_FADD && op <= OP_SEXT) return true;
  if (op >= OP_LOAD && op <= OP_STORE_GLOBAL) return true;
  if (op == OP_CALL) return true;
  if (op >= OP_VEC_LOAD && op <= OP_VEC_HADD) return true;
  return false;
}

@unsafe
export function isSsaFnEligibleWasm(
  ssaFnPtr: usize,
  firstStrPtr: usize,
  hostPrintIdx: i32,
  hostEprintIdx: i32,
  hostExitIdx: i32,
  hostTimeNsIdx: i32
): bool {
  if (ssaFnPtr == 0) return false;
  let f: SsaFunc = ssaFnPtr as SsaFunc;
  if (f.blockCount <= 0 || f.paramCount < 0) return false;
  if (f.rpoCount <= 0) {
    ssaComputeRpoAndPreds(ssaFnPtr);
  }
  let orderCount: i32 = f.rpoCount;
  if (orderCount <= 0) return false;

  for (let ri: i32 = 0; ri < orderCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
    if (
      blk.termOp != TERM_JMP &&
      blk.termOp != TERM_BR &&
      blk.termOp != TERM_RET &&
      blk.termOp != TERM_UNREACHABLE &&
      blk.termOp != TERM_NONE
    ) {
      return false;
    }
    if ((blk.termOp == TERM_JMP || blk.termOp == TERM_BR) && (blk.succ0 < 0 || f.rpoPosPtr[blk.succ0] < 0)) {
      return false;
    }
    if (blk.termOp == TERM_BR && (blk.succ1 < 0 || f.rpoPosPtr[blk.succ1] < 0)) {
      return false;
    }

    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = ssaInstPtr(f, iid) as SsaInst;
      let nxt: i32 = inst.nextInst;
      let op: i32 = inst.op;
      if (op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (!isSupportedWasmSsaOp(op)) return false;

        if (op == OP_PARAM) {
          if (inst.aux < 0 || inst.aux >= f.paramCount) return false;
        } else if (op == OP_STR_ADDR) {
          if (firstStrPtr == 0 || resolveStrOffset(firstStrPtr, inst.imm64 as usize, inst.aux) < 0) {
            return false;
          }
        } else if (op == OP_LOAD_GLOBAL || op == OP_STORE_GLOBAL) {
          if (inst.aux < 0) return false;
        } else if (op == OP_CALL) {
          let fnIdx: i32 = inst.aux;
          if (fnIdx < 0) {
            if (
              fnIdx != BUILTIN_HOST_PRINT &&
              fnIdx != BUILTIN_HOST_EPRINT &&
              fnIdx != BUILTIN_HOST_EXIT &&
              fnIdx != BUILTIN_HOST_TIME_NS
            ) {
              return false;
            }
            if (resolveBuiltinFnIdx(fnIdx, hostPrintIdx, hostEprintIdx, hostExitIdx, hostTimeNsIdx) < 0) {
              return false;
            }
          }
          if (inst.arg1 < 0) return false;
        }
      }
      iid = nxt;
    }
  }
  return true;
}

// ---------- 2. Type Coercion & Stack Helpers ----------

@unsafe
function emitCoerceWasm(b: usize, fromWty: i32, toWty: i32, isUnsigned: bool): void {
  if (fromWty == toWty) return;
  if (fromWty == WASM_V128 || toWty == WASM_V128) return;

  if (fromWty == WASM_I32) {
    if (toWty == WASM_I64) {
      emitByte(b, 0xad if isUnsigned else 0xac); // i64.extend_i32_{u,s}
    } else if (toWty == WASM_F64) {
      emitByte(b, 0xb8 if isUnsigned else 0xb7); // f64.convert_i32_{u,s}
    } else if (toWty == WASM_F32) {
      emitByte(b, 0xb3 if isUnsigned else 0xb2); // f32.convert_i32_{u,s}
    }
    return;
  }

  if (fromWty == WASM_I64) {
    if (toWty == WASM_I32) {
      emitByte(b, 0xa7); // i32.wrap_i64
    } else if (toWty == WASM_F64) {
      emitByte(b, 0xba if isUnsigned else 0xb9); // f64.convert_i64_{u,s}
    } else if (toWty == WASM_F32) {
      emitByte(b, 0xb5 if isUnsigned else 0xb4); // f32.convert_i64_{u,s}
    }
    return;
  }

  if (fromWty == WASM_F32) {
    if (toWty == WASM_F64) {
      emitByte(b, 0xbb); // f64.promote_f32
    } else if (toWty == WASM_I32) {
      emitByte(b, 0xa9 if isUnsigned else 0xa8); // i32.trunc_f32_{u,s}
    } else if (toWty == WASM_I64) {
      emitByte(b, 0xaf if isUnsigned else 0xae); // i64.trunc_f32_{u,s}
    }
    return;
  }

  if (fromWty == WASM_F64) {
    if (toWty == WASM_F32) {
      emitByte(b, 0xb6); // f32.demote_f64
    } else if (toWty == WASM_I32) {
      emitByte(b, 0xab if isUnsigned else 0xaa); // i32.trunc_f64_{u,s}
    } else if (toWty == WASM_I64) {
      emitByte(b, 0xb1 if isUnsigned else 0xb0); // i64.trunc_f64_{u,s}
    }
  }
}

@unsafe
function emitZeroConst(b: usize, wty: i32): void {
  if (wty == WASM_F64) {
    emitByte(b, 0x44);
    emitF64(b, 0.0);
  } else if (wty == WASM_F32) {
    emitByte(b, 0x43);
    emitF32(b, 0.0);
  } else if (wty == WASM_I64) {
    emitByte(b, 0x42);
    emitI32(b, 0);
  } else if (wty == WASM_V128) {
    emitByte(b, 0xfd);
    emitU32(b, 0x0c); // v128.const
    for (let i: i32 = 0; i < 16; i++) emitByte(b, 0);
  } else {
    emitByte(b, 0x41);
    emitI32(b, 0);
  }
}

@unsafe
function emitGetVal(ctx: WasmSsaCtx, v: i32, expectedWty: i32): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  if (v < 0 || v >= f.valCount || ctx.valLocal[v] < 0) {
    emitZeroConst(b, expectedWty);
    return;
  }
  emitByte(b, 0x20); // local.get
  emitU32(b, ctx.valLocal[v]);
  let actualWty: i32 = ctx.valWasmTy[v];
  if (actualWty != expectedWty) {
    emitCoerceWasm(b, actualWty, expectedWty, isUnsignedSsaType(f.valTypePtr[v]));
  }
}

@unsafe
function emitSetOrDropDst(ctx: WasmSsaCtx, dstVal: i32): void {
  let b: usize = ctx.b;
  if (dstVal >= 0 && dstVal < ctx.f.valCount && ctx.valLocal[dstVal] >= 0) {
    emitByte(b, 0x21); // local.set
    emitU32(b, ctx.valLocal[dstVal]);
  } else {
    emitByte(b, 0x1a); // drop
  }
}

@unsafe
function emitPushCondI32(ctx: WasmSsaCtx, condVal: i32): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  if (condVal < 0 || condVal >= f.valCount || ctx.valLocal[condVal] < 0) {
    emitByte(b, 0x41);
    emitI32(b, 0);
    return;
  }
  let wty: i32 = ctx.valWasmTy[condVal];
  emitByte(b, 0x20); // local.get
  emitU32(b, ctx.valLocal[condVal]);
  if (wty == WASM_I64) {
    emitByte(b, 0x42); emitI32(b, 0); // i64.const 0
    emitByte(b, 0x52); // i64.ne
  } else if (wty == WASM_F64) {
    emitByte(b, 0x44); emitF64(b, 0.0);
    emitByte(b, 0x62); // f64.ne
  } else if (wty == WASM_F32) {
    emitByte(b, 0x43); emitF32(b, 0.0);
    emitByte(b, 0x5c); // f32.ne
  }
}

// ---------- 3. Memory Address & Scalar/SIMD Instruction Lowering ----------

@unsafe
function emitMemAddr(ctx: WasmSsaCtx, baseVal: i32, idxVal: i32, scale: i32, disp64: i64): i32 {
  let b: usize = ctx.b;
  let effScale: i32 = scale if scale > 0 else 1;
  let disp: i32 = disp64 as i32;

  emitGetVal(ctx, baseVal, WASM_I32);
  if (idxVal >= 0) {
    emitGetVal(ctx, idxVal, WASM_I32);
    if (effScale > 1) {
      emitByte(b, 0x41); // i32.const
      emitI32(b, effScale);
      emitByte(b, 0x6c); // i32.mul
    }
    emitByte(b, 0x6a); // i32.add
  }
  if (disp < 0) {
    emitByte(b, 0x41); // i32.const
    emitI32(b, disp);
    emitByte(b, 0x6a); // i32.add
    return 0;
  }
  return disp;
}

@unsafe
function emitConstF64Bits(ctx: WasmSsaCtx, bits: i64, dstWty: i32): void {
  let b: usize = ctx.b;
  if (dstWty == WASM_F32) {
    store<i64>(ctx.scratch8, bits);
    emitByte(b, 0x43); // f32.const
    emitF32(b, load<f64>(ctx.scratch8));
  } else {
    emitByte(b, 0x44); // f64.const
    for (let i: i32 = 0; i < 8; i++) {
      emitByte(b, ((bits >> ((i * 8) as i64)) & (0xff as i64)) as i32);
    }
  }
}

@unsafe
function emitIntBinOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let op: i32 = inst.op;
  let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
  if (dstWty != WASM_I32 && dstWty != WASM_I64) dstWty = WASM_I32;
  let is64: bool = dstWty == WASM_I64;
  let isU: bool = isUnsignedSsaType(inst.ty);

  emitGetVal(ctx, inst.arg0, dstWty);
  emitGetVal(ctx, inst.arg1, dstWty);

  if (op == OP_ADD) emitByte(b, 0x7c if is64 else 0x6a);
  else if (op == OP_SUB) emitByte(b, 0x7d if is64 else 0x6b);
  else if (op == OP_MUL) emitByte(b, 0x7e if is64 else 0x6c);
  else if (op == OP_SDIV) emitByte(b, (0x80 if isU else 0x7f) if is64 else (0x6e if isU else 0x6d));
  else if (op == OP_SREM) emitByte(b, (0x82 if isU else 0x81) if is64 else (0x70 if isU else 0x6f));
  else if (op == OP_AND) emitByte(b, 0x83 if is64 else 0x71);
  else if (op == OP_OR) emitByte(b, 0x84 if is64 else 0x72);
  else if (op == OP_XOR) emitByte(b, 0x85 if is64 else 0x73);
  else if (op == OP_SHL) emitByte(b, 0x86 if is64 else 0x74);
  else if (op == OP_ASHR) emitByte(b, (0x88 if isU else 0x87) if is64 else (0x76 if isU else 0x75));

  emitSetOrDropDst(ctx, inst.dstVal);
}

@unsafe
function emitFloatBinOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let op: i32 = inst.op;
  let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
  if (dstWty != WASM_F32 && dstWty != WASM_F64) dstWty = WASM_F64;
  let isF32: bool = dstWty == WASM_F32;

  emitGetVal(ctx, inst.arg0, dstWty);
  emitGetVal(ctx, inst.arg1, dstWty);

  if (op == OP_FADD) emitByte(b, 0x92 if isF32 else 0xa0);
  else if (op == OP_FSUB) emitByte(b, 0x93 if isF32 else 0xa1);
  else if (op == OP_FMUL) emitByte(b, 0x94 if isF32 else 0xa2);
  else if (op == OP_FDIV) emitByte(b, 0x95 if isF32 else 0xa3);

  emitSetOrDropDst(ctx, inst.dstVal);
}

@unsafe
function emitCmpOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let w0: i32 = ssaValWasmType(f, inst.arg0);
  let w1: i32 = ssaValWasmType(f, inst.arg1);
  let cmpWty: i32 = WASM_I64 if (w0 == WASM_I64 || w1 == WASM_I64) else WASM_I32;
  let is64: bool = cmpWty == WASM_I64;
  let isU: bool = isUnsignedSsaType(f.valTypePtr[inst.arg0]) || isUnsignedSsaType(f.valTypePtr[inst.arg1]);
  let cc: i32 = inst.aux;

  emitGetVal(ctx, inst.arg0, cmpWty);
  emitGetVal(ctx, inst.arg1, cmpWty);

  if (cc == CC_EQ) emitByte(b, 0x51 if is64 else 0x46);
  else if (cc == CC_NE) emitByte(b, 0x52 if is64 else 0x47);
  else if (cc == CC_LT) emitByte(b, (0x54 if isU else 0x53) if is64 else (0x49 if isU else 0x48));
  else if (cc == CC_GT) emitByte(b, (0x56 if isU else 0x55) if is64 else (0x4b if isU else 0x4a));
  else if (cc == CC_LE) emitByte(b, (0x58 if isU else 0x57) if is64 else (0x4d if isU else 0x4c));
  else emitByte(b, (0x5a if isU else 0x59) if is64 else (0x4f if isU else 0x4e)); // CC_GE

  let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
  if (dstWty != WASM_I32) emitCoerceWasm(b, WASM_I32, dstWty, true);
  emitSetOrDropDst(ctx, inst.dstVal);
}

@unsafe
function emitFcmpOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let w0: i32 = ssaValWasmType(f, inst.arg0);
  let w1: i32 = ssaValWasmType(f, inst.arg1);
  let cmpWty: i32 = WASM_F32 if (w0 == WASM_F32 && w1 == WASM_F32) else WASM_F64;
  let isF32: bool = cmpWty == WASM_F32;
  let cc: i32 = inst.aux;

  emitGetVal(ctx, inst.arg0, cmpWty);
  emitGetVal(ctx, inst.arg1, cmpWty);

  if (cc == CC_EQ) emitByte(b, 0x5b if isF32 else 0x61);
  else if (cc == CC_NE) emitByte(b, 0x5c if isF32 else 0x62);
  else if (cc == CC_LT) emitByte(b, 0x5d if isF32 else 0x63);
  else if (cc == CC_GT) emitByte(b, 0x5e if isF32 else 0x64);
  else if (cc == CC_LE) emitByte(b, 0x5f if isF32 else 0x65);
  else emitByte(b, 0x60 if isF32 else 0x66); // CC_GE

  let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
  if (dstWty != WASM_I32) emitCoerceWasm(b, WASM_I32, dstWty, true);
  emitSetOrDropDst(ctx, inst.dstVal);
}

@unsafe
function emitSextOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let srcTy: i32 = inst.aux;
  let srcWty: i32 = ssaValWasmType(f, inst.arg0);
  let dstWty: i32 = ssaValWasmType(f, inst.dstVal);

  emitGetVal(ctx, inst.arg0, srcWty);
  if (srcWty == WASM_I64 && dstWty == WASM_I64) {
    if (srcTy == TY_I8) {
      emitByte(b, 0x42); emitI32(b, 56); emitByte(b, 0x86); // i64.shl 56
      emitByte(b, 0x42); emitI32(b, 56); emitByte(b, 0x87); // i64.shr_s 56
    } else if (srcTy == TY_I16) {
      emitByte(b, 0x42); emitI32(b, 48); emitByte(b, 0x86); // i64.shl 48
      emitByte(b, 0x42); emitI32(b, 48); emitByte(b, 0x87); // i64.shr_s 48
    } else if (srcTy == TY_I32) {
      emitByte(b, 0xa7); // i32.wrap_i64
      emitByte(b, 0xac); // i64.extend_i32_s
    }
  } else {
    if (srcWty == WASM_I64) emitByte(b, 0xa7); // i32.wrap_i64
    if (srcTy == TY_I8) {
      emitByte(b, 0x41); emitI32(b, 24); emitByte(b, 0x74); // i32.shl 24
      emitByte(b, 0x41); emitI32(b, 24); emitByte(b, 0x75); // i32.shr_s 24
    } else if (srcTy == TY_I16) {
      emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x74); // i32.shl 16
      emitByte(b, 0x41); emitI32(b, 16); emitByte(b, 0x75); // i32.shr_s 16
    }
    if (dstWty == WASM_I64) emitByte(b, 0xac); // i64.extend_i32_s
  }
  emitSetOrDropDst(ctx, inst.dstVal);
}

@unsafe
function emitLoadOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let auxTy: i32 = inst.aux & 65535;
  let memTy: i32 = auxTy if auxTy != 0 else inst.ty;
  let off: i32 = emitMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64);

  let loadedWty: i32 = WASM_I32;
  if (memTy == TY_U8) {
    emitByte(b, 0x2d); emitU32(b, 0); emitU32(b, off); // i32.load8_u
  } else if (memTy == TY_I8) {
    emitByte(b, 0x2c); emitU32(b, 0); emitU32(b, off); // i32.load8_s
  } else if (memTy == TY_U16) {
    emitByte(b, 0x2f); emitU32(b, 1); emitU32(b, off); // i32.load16_u
  } else if (memTy == TY_I16) {
    emitByte(b, 0x2e); emitU32(b, 1); emitU32(b, off); // i32.load16_s
  } else if (memTy == TY_F64) {
    emitByte(b, 0x2b); emitU32(b, 3); emitU32(b, off); // f64.load
    loadedWty = WASM_F64;
  } else if (memTy == TY_F32) {
    emitByte(b, 0x2a); emitU32(b, 2); emitU32(b, off); // f32.load
    loadedWty = WASM_F32;
  } else if (memTy == TY_I64 || memTy == TY_U64) {
    emitByte(b, 0x29); emitU32(b, 3); emitU32(b, off); // i64.load
    loadedWty = WASM_I64;
  } else {
    emitByte(b, 0x28); emitU32(b, 2); emitU32(b, off); // i32.load
  }

  let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
  if (loadedWty != dstWty) {
    emitCoerceWasm(b, loadedWty, dstWty, isUnsignedSsaType(memTy));
  }
  emitSetOrDropDst(ctx, inst.dstVal);
}

@unsafe
function emitStoreOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let b: usize = ctx.b;
  let auxTy: i32 = inst.aux & 65535;
  let memTy: i32 = auxTy if auxTy != 0 else inst.ty;
  let off: i32 = emitMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64);
  let valWty: i32 = wasmValType(memTy);

  emitGetVal(ctx, inst.arg2, valWty);

  if (memTy == TY_U8 || memTy == TY_I8) {
    emitByte(b, 0x3a); emitU32(b, 0); emitU32(b, off); // i32.store8
  } else if (memTy == TY_U16 || memTy == TY_I16) {
    emitByte(b, 0x3b); emitU32(b, 1); emitU32(b, off); // i32.store16
  } else if (memTy == TY_F64) {
    emitByte(b, 0x39); emitU32(b, 3); emitU32(b, off); // f64.store
  } else if (memTy == TY_F32) {
    emitByte(b, 0x38); emitU32(b, 2); emitU32(b, off); // f32.store
  } else if (memTy == TY_I64 || memTy == TY_U64) {
    emitByte(b, 0x37); emitU32(b, 3); emitU32(b, off); // i64.store
  } else {
    emitByte(b, 0x36); emitU32(b, 2); emitU32(b, off); // i32.store
  }
}

@unsafe
function emitCallOp(ctx: WasmSsaCtx, inst: SsaInst): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let st: EmitState = ctx.st;
  let argStart: i32 = inst.arg0;
  let argc: i32 = inst.arg1;
  let fnIdx: i32 = inst.aux;

  let callIdx: i32 = fnIdx;
  if (fnIdx < 0) {
    callIdx = resolveBuiltinFnIdx(fnIdx, ctx.hostPrintIdx, ctx.hostEprintIdx, ctx.hostExitIdx, ctx.hostTimeNsIdx);
    for (let i: i32 = 0; i < argc; i++) {
      let av: i32 = f.callArgsPtr[argStart + i];
      emitGetVal(ctx, av, WASM_I32);
    }
  } else {
    if (st.threadShift > 0 && callIdx >= st.impCount) callIdx += st.threadShift;
    for (let i: i32 = 0; i < argc; i++) {
      let av: i32 = f.callArgsPtr[argStart + i];
      emitGetVal(ctx, av, ssaValWasmType(f, av));
    }
  }

  emitByte(b, 0x10); // call
  emitU32(b, callIdx);

  if (inst.ty != TY_VOID) {
    emitSetOrDropDst(ctx, inst.dstVal);
  }
}

@unsafe
function emitSsaInstWasm(ctx: WasmSsaCtx, inst: SsaInst): void {
  if ((inst.flags & IF_DEAD) != 0) return;
  let op: i32 = inst.op;
  if (op == OP_NOP || op == OP_PARAM || op == OP_BLK_PARAM) return;

  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;

  if (op == OP_CONST_I64) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty == WASM_I64) {
      emitByte(b, 0x42); emitI64(b, inst.imm64);
    } else if (dstWty == WASM_F64) {
      emitByte(b, 0x44); emitF64(b, inst.imm64 as f64);
    } else if (dstWty == WASM_F32) {
      emitByte(b, 0x43); emitF32(b, inst.imm64 as f64);
    } else {
      emitByte(b, 0x41); emitI32(b, inst.imm64 as i32);
    }
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_CONST_F64) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    emitConstF64Bits(ctx, inst.imm64, dstWty);
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_STR_ADDR) {
    let off: i32 = resolveStrOffset(ctx.firstStrPtr, inst.imm64 as usize, inst.aux);
    emitByte(b, 0x41); emitI32(b, off);
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty == WASM_I64) emitByte(b, 0xad);
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_COPY) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    emitGetVal(ctx, inst.arg0, dstWty);
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op >= OP_ADD && op <= OP_ASHR) {
    emitIntBinOp(ctx, inst);
    return;
  }

  if (op == OP_NEG) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty == WASM_I64) {
      emitByte(b, 0x42); emitI32(b, 0);
      emitGetVal(ctx, inst.arg0, WASM_I64);
      emitByte(b, 0x7d); // i64.sub
    } else {
      emitByte(b, 0x41); emitI32(b, 0);
      emitGetVal(ctx, inst.arg0, WASM_I32);
      emitByte(b, 0x6b); // i32.sub
    }
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_NOT) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty == WASM_I64) {
      emitGetVal(ctx, inst.arg0, WASM_I64);
      emitByte(b, 0x42); emitI64(b, -1i64);
      emitByte(b, 0x85); // i64.xor
    } else {
      emitGetVal(ctx, inst.arg0, WASM_I32);
      emitByte(b, 0x41); emitI32(b, -1);
      emitByte(b, 0x73); // i32.xor
    }
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_LNOT) {
    let srcWty: i32 = ssaValWasmType(f, inst.arg0);
    if (srcWty == WASM_I64) {
      emitGetVal(ctx, inst.arg0, WASM_I64);
      emitByte(b, 0x50); // i64.eqz
    } else {
      emitGetVal(ctx, inst.arg0, WASM_I32);
      emitByte(b, 0x45); // i32.eqz
    }
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty != WASM_I32) emitCoerceWasm(b, WASM_I32, dstWty, true);
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op >= OP_FADD && op <= OP_FDIV) {
    emitFloatBinOp(ctx, inst);
    return;
  }

  if (op == OP_FMA) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty != WASM_F32 && dstWty != WASM_F64) dstWty = WASM_F64;
    let isF32: bool = dstWty == WASM_F32;
    emitGetVal(ctx, inst.arg0, dstWty);
    emitGetVal(ctx, inst.arg1, dstWty);
    emitByte(b, 0x94 if isF32 else 0xa2); // f{32,64}.mul
    emitGetVal(ctx, inst.arg2, dstWty);
    emitByte(b, 0x92 if isF32 else 0xa0); // f{32,64}.add
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_FNEG) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty != WASM_F32 && dstWty != WASM_F64) dstWty = WASM_F64;
    emitGetVal(ctx, inst.arg0, dstWty);
    emitByte(b, 0x8c if dstWty == WASM_F32 else 0x9a);
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_CMP) { emitCmpOp(ctx, inst); return; }
  if (op == OP_FCMP) { emitFcmpOp(ctx, inst); return; }

  if (op == OP_SELECT) {
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    emitGetVal(ctx, inst.arg1, dstWty);
    emitGetVal(ctx, inst.arg2, dstWty);
    emitPushCondI32(ctx, inst.arg0);
    emitByte(b, 0x1b); // select
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_ITOF) {
    let srcTy: i32 = inst.aux if inst.aux != 0 else f.valTypePtr[inst.arg0];
    let srcWty: i32 = ssaValWasmType(f, inst.arg0);
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty != WASM_F32 && dstWty != WASM_F64) dstWty = WASM_F64;
    emitGetVal(ctx, inst.arg0, srcWty);
    emitCoerceWasm(b, srcWty, dstWty, isUnsignedSsaType(srcTy));
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_FTOI) {
    let dstTy: i32 = inst.ty if inst.ty != 0 else inst.aux;
    let srcWty: i32 = ssaValWasmType(f, inst.arg0);
    if (srcWty != WASM_F32 && srcWty != WASM_F64) srcWty = WASM_F64;
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty != WASM_I32 && dstWty != WASM_I64) dstWty = WASM_I32;
    emitGetVal(ctx, inst.arg0, srcWty);
    emitCoerceWasm(b, srcWty, dstWty, isUnsignedSsaType(dstTy));
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_SEXT) { emitSextOp(ctx, inst); return; }
  if (op == OP_LOAD) { emitLoadOp(ctx, inst); return; }
  if (op == OP_STORE) { emitStoreOp(ctx, inst); return; }

  if (op == OP_LOAD_GLOBAL) {
    emitByte(b, 0x23); // global.get
    emitU32(b, inst.aux);
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_STORE_GLOBAL) {
    let gWty: i32 = wasmValType(inst.ty) if inst.ty != 0 else ssaValWasmType(f, inst.arg0);
    emitGetVal(ctx, inst.arg0, gWty);
    emitByte(b, 0x24); // global.set
    emitU32(b, inst.aux);
    return;
  }

  if (op == OP_CALL) { emitCallOp(ctx, inst); return; }

  // 2-wide f64 WASM v128 SIMD opcodes (0xFD prefix)
  if (op == OP_VEC_LOAD) {
    let off: i32 = emitMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64);
    emitByte(b, 0xfd); emitU32(b, 0x00); emitU32(b, 3); emitU32(b, off); // v128.load
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_STORE) {
    let off: i32 = emitMemAddr(ctx, inst.arg0, inst.arg1, (inst.aux >> 16) & 65535, inst.imm64);
    emitGetVal(ctx, inst.arg2, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0x0b); emitU32(b, 3); emitU32(b, off); // v128.store
    return;
  }

  if (op == OP_VEC_ADD) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitGetVal(ctx, inst.arg1, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe4 if inst.ty == TY_F32 else 0xf0); // f32x4.add / f64x2.add
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_SUB) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitGetVal(ctx, inst.arg1, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe5 if inst.ty == TY_F32 else 0xf1); // f32x4.sub / f64x2.sub
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_MUL) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitGetVal(ctx, inst.arg1, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe6 if inst.ty == TY_F32 else 0xf2); // f32x4.mul / f64x2.mul
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_MIN) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitGetVal(ctx, inst.arg1, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe8 if inst.ty == TY_F32 else 0xf4); // f32x4.min / f64x2.min
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_MAX) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitGetVal(ctx, inst.arg1, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe9 if inst.ty == TY_F32 else 0xf5); // f32x4.max / f64x2.max
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_FMA) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitGetVal(ctx, inst.arg1, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe6 if inst.ty == TY_F32 else 0xf2); // mul
    emitGetVal(ctx, inst.arg2, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0xe4 if inst.ty == TY_F32 else 0xf0); // add
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_SPLAT) {
    emitGetVal(ctx, inst.arg0, WASM_F32 if inst.ty == TY_F32 else WASM_F64);
    emitByte(b, 0xfd); emitU32(b, 0x13 if inst.ty == TY_F32 else 0x14); // f32x4.splat / f64x2.splat
    emitSetOrDropDst(ctx, inst.dstVal);
    return;
  }

  if (op == OP_VEC_HADD) {
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0x21); emitByte(b, 0x00); // f64x2.extract_lane 0
    emitGetVal(ctx, inst.arg0, WASM_V128);
    emitByte(b, 0xfd); emitU32(b, 0x21); emitByte(b, 0x01); // f64x2.extract_lane 1
    emitByte(b, 0xa0); // f64.add
    let dstWty: i32 = ssaValWasmType(f, inst.dstVal);
    if (dstWty != WASM_F64) emitCoerceWasm(b, WASM_F64, dstWty, false);
    emitSetOrDropDst(ctx, inst.dstVal);
  }
}

// ---------- 4. CFG Edge Copies & Terminators ----------

@unsafe
function emitEdgeCopiesWasm(ctx: WasmSsaCtx, targetBlkId: i32, argStart: i32, argCount: i32): void {
  if (argCount <= 0 || targetBlkId < 0) return;
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let tBlk: SsaBlock = ssaBlockPtr(f, targetBlkId) as SsaBlock;
  let cnt: i32 = argCount if argCount < tBlk.paramCount else tBlk.paramCount;
  if (cnt <= 0) return;

  // Push all edge args onto WASM stack first, then pop in reverse -> parallel-copy safe
  for (let i: i32 = 0; i < cnt; i++) {
    let pVal: i32 = f.blockParamsPtr[tBlk.paramStart + i];
    if (pVal >= 0 && pVal < f.valCount && ctx.valLocal[pVal] >= 0) {
      let aVal: i32 = f.jmpArgsPtr[argStart + i];
      emitGetVal(ctx, aVal, ctx.valWasmTy[pVal]);
    }
  }
  let idx: i32 = cnt - 1;
  while (idx >= 0) {
    let pVal: i32 = f.blockParamsPtr[tBlk.paramStart + idx];
    if (pVal >= 0 && pVal < f.valCount && ctx.valLocal[pVal] >= 0) {
      emitByte(b, 0x21); // local.set
      emitU32(b, ctx.valLocal[pVal]);
    }
    idx -= 1;
  }
}

@unsafe
function emitJumpToTargetWasm(
  ctx: WasmSsaCtx,
  curRi: i32,
  targetBlkId: i32,
  argStart: i32,
  argCount: i32,
  dispatchDepth: i32
): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  emitEdgeCopiesWasm(ctx, targetBlkId, argStart, argCount);
  let targetRi: i32 = f.rpoPosPtr[targetBlkId];
  emitByte(b, 0x41); emitI32(b, targetRi);
  emitByte(b, 0x21); emitU32(b, ctx.pcLocal);
  if (targetRi <= curRi) {
    emitByte(b, 0x0c); // br $dispatch
    emitU32(b, ctx.st.blockDepth - dispatchDepth);
  }
}

@unsafe
function emitTerminatorWasm(
  ctx: WasmSsaCtx,
  blk: SsaBlock,
  curRi: i32,
  exitDepth: i32,
  dispatchDepth: i32
): void {
  let f: SsaFunc = ctx.f;
  let b: usize = ctx.b;
  let st: EmitState = ctx.st;
  let term: i32 = blk.termOp;

  if (term == TERM_JMP) {
    emitJumpToTargetWasm(ctx, curRi, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, dispatchDepth);
    return;
  }

  if (term == TERM_BR) {
    emitPushCondI32(ctx, blk.condVal);
    emitByte(b, 0x04); emitByte(b, 0x40); // if (void)
    st.blockDepth += 1;
    emitJumpToTargetWasm(ctx, curRi, blk.succ0, blk.jmpArg0Start, blk.jmpArg0Count, dispatchDepth);
    emitByte(b, 0x05); // else
    emitJumpToTargetWasm(ctx, curRi, blk.succ1, blk.jmpArg1Start, blk.jmpArg1Count, dispatchDepth);
    emitByte(b, 0x0b); // end if
    st.blockDepth -= 1;
    return;
  }

  if (term == TERM_RET) {
    if (f.retType != TY_VOID) {
      emitGetVal(ctx, blk.retVal, wasmValType(f.retType));
    }
    emitByte(b, 0x0f); // return
    return;
  }

  if (term == TERM_UNREACHABLE) {
    emitByte(b, 0x00); // unreachable
    return;
  }

  if (exitDepth >= 0) {
    emitByte(b, 0x0c); // br $exit
    emitU32(b, st.blockDepth - exitDepth);
  }
}

// ---------- 5. Local Allocation & Entry Point ----------

@unsafe
function markValUsed(used: ptr<u8>, valCount: i32, v: i32): void {
  if (v >= 0 && v < valCount) used[v] = 1u8;
}

@unsafe
export function emitSsaFnWasmWithEnv(
  st: EmitState,
  ssaFnPtr: usize,
  baseLocalCount: i32,
  firstStrPtr: usize,
  hostPrintIdx: i32,
  hostEprintIdx: i32,
  hostExitIdx: i32,
  hostTimeNsIdx: i32
): bool {
  if (!isSsaFnEligibleWasm(ssaFnPtr, firstStrPtr, hostPrintIdx, hostEprintIdx, hostExitIdx, hostTimeNsIdx)) {
    return false;
  }

  let f: SsaFunc = ssaFnPtr as SsaFunc;
  let b: usize = st.out;
  let orderCount: i32 = f.rpoCount;
  let paramCount: i32 = f.paramCount;
  let effBase: i32 = baseLocalCount if baseLocalCount > paramCount else paramCount;

  let vc: i32 = f.valCount if f.valCount > 0 else 1;
  let valLocal: ptr<i32> = alloc(vc * 4) as ptr<i32>;
  let valWasmTy: ptr<i32> = alloc(vc * 4) as ptr<i32>;
  let needLocal: ptr<u8> = alloc(vc) as ptr<u8>;
  for (let v: i32 = 0; v < vc; v++) {
    valLocal[v] = -1;
    valWasmTy[v] = ssaValWasmType(f, v) if v < f.valCount else WASM_I32;
    needLocal[v] = 0u8;
  }

  let blk0: SsaBlock = ssaBlockPtr(f, f.rpoPtr[0]) as SsaBlock;
  let needCfgDispatch: bool = orderCount > 1 || blk0.termOp == TERM_JMP || blk0.termOp == TERM_BR;

  for (let ri: i32 = 0; ri < orderCount; ri++) {
    let bId: i32 = f.rpoPtr[ri];
    let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;
    for (let pi: i32 = 0; pi < blk.paramCount; pi++) {
      markValUsed(needLocal, f.valCount, f.blockParamsPtr[blk.paramStart + pi]);
    }
    let iid: i32 = blk.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = ssaInstPtr(f, iid) as SsaInst;
      if (inst.op != OP_NOP && (inst.flags & IF_DEAD) == 0) {
        if (inst.op == OP_PARAM) {
          if (inst.dstVal >= 0 && inst.dstVal < f.valCount) {
            valLocal[inst.dstVal] = inst.aux;
          }
        } else {
          if (inst.dstVal >= 0 && !(inst.op == OP_CALL && inst.ty == TY_VOID)) {
            markValUsed(needLocal, f.valCount, inst.dstVal);
          }
          if (inst.op == OP_CALL) {
            for (let ai: i32 = 0; ai < inst.arg1; ai++) {
              markValUsed(needLocal, f.valCount, f.callArgsPtr[inst.arg0 + ai]);
            }
          } else {
            markValUsed(needLocal, f.valCount, inst.arg0);
            markValUsed(needLocal, f.valCount, inst.arg1);
            markValUsed(needLocal, f.valCount, inst.arg2);
          }
        }
      }
      iid = inst.nextInst;
    }
    if (blk.termOp == TERM_BR) markValUsed(needLocal, f.valCount, blk.condVal);
    if (blk.termOp == TERM_RET) markValUsed(needLocal, f.valCount, blk.retVal);
    for (let k: i32 = 0; k < blk.jmpArg0Count; k++) markValUsed(needLocal, f.valCount, f.jmpArgsPtr[blk.jmpArg0Start + k]);
    for (let k: i32 = 0; k < blk.jmpArg1Count; k++) markValUsed(needLocal, f.valCount, f.jmpArgsPtr[blk.jmpArg1Start + k]);
  }

  // Assign WASM locals grouped by WASM valtype starting at effBase
  let nextLocal: i32 = effBase;
  let cntI32: i32 = effBase - paramCount;
  let cntI64: i32 = 0;
  let cntF32: i32 = 0;
  let cntF64: i32 = 0;
  let cntV128: i32 = 0;

  for (let v: i32 = 0; v < f.valCount; v++) {
    if (needLocal[v] != 0 && valLocal[v] < 0 && valWasmTy[v] == WASM_I32) {
      valLocal[v] = nextLocal; nextLocal += 1; cntI32 += 1;
    }
  }
  let pcLocal: i32 = -1;
  if (needCfgDispatch) {
    pcLocal = nextLocal;
    nextLocal += 1;
    cntI32 += 1;
  }
  for (let v: i32 = 0; v < f.valCount; v++) {
    if (needLocal[v] != 0 && valLocal[v] < 0 && valWasmTy[v] == WASM_I64) {
      valLocal[v] = nextLocal; nextLocal += 1; cntI64 += 1;
    }
  }
  for (let v: i32 = 0; v < f.valCount; v++) {
    if (needLocal[v] != 0 && valLocal[v] < 0 && valWasmTy[v] == WASM_F32) {
      valLocal[v] = nextLocal; nextLocal += 1; cntF32 += 1;
    }
  }
  for (let v: i32 = 0; v < f.valCount; v++) {
    if (needLocal[v] != 0 && valLocal[v] < 0 && valWasmTy[v] == WASM_F64) {
      valLocal[v] = nextLocal; nextLocal += 1; cntF64 += 1;
    }
  }
  for (let v: i32 = 0; v < f.valCount; v++) {
    if (needLocal[v] != 0 && valLocal[v] < 0 && valWasmTy[v] == WASM_V128) {
      valLocal[v] = nextLocal; nextLocal += 1; cntV128 += 1;
    }
  }

  let localGroups: i32 =
    (1 if cntI32 > 0 else 0) +
    (1 if cntI64 > 0 else 0) +
    (1 if cntF32 > 0 else 0) +
    (1 if cntF64 > 0 else 0) +
    (1 if cntV128 > 0 else 0);
  emitU32(b, localGroups);
  if (cntI32 > 0) { emitU32(b, cntI32); emitByte(b, WASM_I32); }
  if (cntI64 > 0) { emitU32(b, cntI64); emitByte(b, WASM_I64); }
  if (cntF32 > 0) { emitU32(b, cntF32); emitByte(b, WASM_F32); }
  if (cntF64 > 0) { emitU32(b, cntF64); emitByte(b, WASM_F64); }
  if (cntV128 > 0) { emitU32(b, cntV128); emitByte(b, WASM_V128); }

  let ctxPtr: usize = alloc(sizeof(WasmSsaCtx));
  let ctx: WasmSsaCtx = ctxPtr as WasmSsaCtx;
  ctx.st = st;
  ctx.b = b;
  ctx.f = f;
  ctx.valLocal = valLocal;
  ctx.valWasmTy = valWasmTy;
  ctx.pcLocal = pcLocal;
  ctx.firstStrPtr = firstStrPtr;
  ctx.hostPrintIdx = hostPrintIdx;
  ctx.hostEprintIdx = hostEprintIdx;
  ctx.hostExitIdx = hostExitIdx;
  ctx.hostTimeNsIdx = hostTimeNsIdx;
  ctx.scratch8 = alloc(8);

  if (!needCfgDispatch) {
    let iid: i32 = blk0.firstInst;
    while (iid >= 0) {
      let inst: SsaInst = ssaInstPtr(f, iid) as SsaInst;
      emitSsaInstWasm(ctx, inst);
      iid = inst.nextInst;
    }
    emitTerminatorWasm(ctx, blk0, 0, -1, -1);
  } else {
    emitByte(b, 0x41); emitI32(b, 0);
    emitByte(b, 0x21); emitU32(b, pcLocal);

    emitByte(b, 0x02); emitByte(b, 0x40); // block ($exit)
    st.blockDepth += 1;
    let exitDepth: i32 = st.blockDepth;

    emitByte(b, 0x03); emitByte(b, 0x40); // loop ($dispatch)
    st.blockDepth += 1;
    let dispatchDepth: i32 = st.blockDepth;
    st.cfgDispatchDepth = dispatchDepth;
    st.pcLocal = pcLocal;

    for (let ri: i32 = 0; ri < orderCount; ri++) {
      let bId: i32 = f.rpoPtr[ri];
      let blk: SsaBlock = ssaBlockPtr(f, bId) as SsaBlock;

      emitByte(b, 0x20); emitU32(b, pcLocal);
      emitByte(b, 0x41); emitI32(b, ri);
      emitByte(b, 0x46); // i32.eq
      emitByte(b, 0x04); emitByte(b, 0x40); // if (void)
      st.blockDepth += 1;

      let iid: i32 = blk.firstInst;
      while (iid >= 0) {
        let inst: SsaInst = ssaInstPtr(f, iid) as SsaInst;
        emitSsaInstWasm(ctx, inst);
        iid = inst.nextInst;
      }
      emitTerminatorWasm(ctx, blk, ri, exitDepth, dispatchDepth);

      emitByte(b, 0x0b); // end if
      st.blockDepth -= 1;
    }

    emitByte(b, 0x0b); // end loop ($dispatch)
    st.blockDepth -= 1;
    emitByte(b, 0x0b); // end block ($exit)
    st.blockDepth -= 1;
  }

  // Implicit fallback return + end of function
  if (f.retType != TY_VOID) {
    emitZeroConst(b, wasmValType(f.retType));
  }
  emitByte(b, 0x0b);
  return true;
}

@unsafe
export function emitSsaFnWasm(st: EmitState, ssaFnPtr: usize, baseLocalCount: i32): bool {
  return emitSsaFnWasmWithEnv(st, ssaFnPtr, baseLocalCount, 0, -1, -1, -1, -1);
}
