// SPDX-License-Identifier: AGPL-3.0-or-later
// Concrete MIR Interpreter Test Suite:
// - Integer & float arithmetic (unary, binary, bitwise, FMA, frem, overflow, div0)
// - Comparisons (all 10 ICMP codes + FCMP including NaN semantics)
// - Casts (sext, zext, trunc, sitofp, uitofp, fptosi, fptoui, fpext, fptrunc, bitcast)
// - Control flow (branches, jumps, switch, block params / phi, unreachable)
// - Loops (sum, factorial, fibonacci with parallel block-param copy)
// - Calls & recursion (direct, indirect via fn.addr, depth & step limits)
// - Stack slots, memory loads/stores, globals, strings, mem ops, atomics, OOB
// - Structs & arrays (field.addr, index.addr, heap slot persistence, GC objects)
// - Builtins (f64 math, trap) and convenience entry points
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "../src/ir/mir";
import { bitsToF64, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import {
  bitsToF32,
  f32ToBits,
  MIR_INTERP_ERR_DIV_BY_ZERO,
  MIR_INTERP_ERR_FN_NOT_FOUND,
  MIR_INTERP_ERR_OOB_MEM,
  MIR_INTERP_ERR_OVERFLOW,
  MIR_INTERP_ERR_STACK_OVERFLOW,
  MIR_INTERP_ERR_STEP_LIMIT,
  MIR_INTERP_ERR_TRAP,
  MIR_INTERP_ERR_UNREACHABLE,
  MIR_INTERP_OK,
  MirInterp,
  mirInterpCallByName,
} from "../src/ir/mir-interp";
import {
  AS_GLOBAL,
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
  CC_DEFAULT,
  EFF_ALL,
  FP_STRICT,
  FPR_RNE,
  LINK_EXPORT,
  LINK_INTERNAL,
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
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FN_ADDR,
  MIR_OP_FNEG,
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GLOBAL_ADDR,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_NEG,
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
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MO_RELAXED,
  MS_THREAD,
  OVF_TRAP,
  packInstFlags,
  REG_SEQ,
  REPR_DEFAULT,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I16,
  TY_MIR_I32,
  TY_MIR_I64,
  TY_MIR_I8,
  TY_MIR_PTR_U8,
  TY_MIR_U16,
  TY_MIR_U32,
  TY_MIR_U64,
  TY_MIR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import {
  BUILTIN_F64_ABS,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_COPYSIGN,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_TRUNC,
  BUILTIN_TRAP,
} from "../src/ir/types";

function approxEq(a: f64, b: f64, eps: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= eps;
}

function makeSimpleFn(mod: MirModule, name: String, retTy: i32): MirFunc {
  let fn = new MirFunc(0, name.data as usize, name.len as i32, TY_MIR_VOID, retTy, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  return fn;
}

function evalBinI32(op: i32, a: i32, b: i32, outPtr: i32*): i32 {
  let mod = new MirModule();
  let fnName: String = "bin";
  let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
  let bld = new MirBuilder(mod, fn);
  let pa = bld.addFuncParam(TY_MIR_I32);
  let pb = bld.addFuncParam(TY_MIR_I32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let res = bld.appendInst2(op, TY_MIR_I32, 0, 0, 0 as i64, 0, pa, pb);
  bld.setTermRet(bb0, res);

  let vm = new MirInterp(mod);
  let rc = vm.call2(fn.id, a as i64, b as i64);
  unsafe { outPtr[0] = vm.resultI32(); }
  return rc;
}

function evalICmpI32(cc: i32, a: i32, b: i32): i32 {
  let mod = new MirModule();
  let fnName: String = "icmp";
  let fn = makeSimpleFn(mod, fnName, TY_MIR_BOOL);
  let bld = new MirBuilder(mod, fn);
  let pa = bld.addFuncParam(TY_MIR_I32);
  let pb = bld.addFuncParam(TY_MIR_I32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let res = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, pa, pb);
  bld.setTermRet(bb0, res);

  let vm = new MirInterp(mod);
  if (vm.call2(fn.id, a as i64, b as i64) != MIR_INTERP_OK) return -1;
  return 1 if vm.resultBool() else 0;
}

export function test_mir_interp_int_arithmetic_and_bitwise(): i32 {
  let out: i32* = 0 as i32*;
  unsafe { out = alloc(4) as i32*; }

  unsafe {
    if (evalBinI32(MIR_OP_ADD, 17, 25, out) != MIR_INTERP_OK || out[0] != 42) return 1;
    if (evalBinI32(MIR_OP_SUB, 10, 27, out) != MIR_INTERP_OK || out[0] != -17) return 2;
    if (evalBinI32(MIR_OP_MUL, -6, 7, out) != MIR_INTERP_OK || out[0] != -42) return 3;
    if (evalBinI32(MIR_OP_SDIV, -20, 3, out) != MIR_INTERP_OK || out[0] != -6) return 4;
    if (evalBinI32(MIR_OP_SREM, -20, 3, out) != MIR_INTERP_OK || out[0] != -2) return 5;
    // Unsigned div/rem: -2 as u32 is 4294967294
    if (evalBinI32(MIR_OP_UDIV, -2, 2, out) != MIR_INTERP_OK || (out[0] as u32) != (2147483647 as u32)) return 6;
    if (evalBinI32(MIR_OP_UREM, -1, 10, out) != MIR_INTERP_OK || out[0] != 5) return 7;
    if (evalBinI32(MIR_OP_AND, 0x0f0f, 0x00ff, out) != MIR_INTERP_OK || out[0] != 0x000f) return 8;
    if (evalBinI32(MIR_OP_OR, 0x0f00, 0x000f, out) != MIR_INTERP_OK || out[0] != 0x0f0f) return 9;
    if (evalBinI32(MIR_OP_XOR, 0xff, 0x0f, out) != MIR_INTERP_OK || out[0] != 0xf0) return 10;
    if (evalBinI32(MIR_OP_SHL, 3, 4, out) != MIR_INTERP_OK || out[0] != 48) return 11;
    if (evalBinI32(MIR_OP_ASHR, -16, 2, out) != MIR_INTERP_OK || out[0] != -4) return 12;
    if (evalBinI32(MIR_OP_LSHR, -16, 28, out) != MIR_INTERP_OK || out[0] != 15) return 13;

    // Division by zero
    if (evalBinI32(MIR_OP_SDIV, 10, 0, out) != MIR_INTERP_ERR_DIV_BY_ZERO) return 14;
    if (evalBinI32(MIR_OP_UDIV, 10, 0, out) != MIR_INTERP_ERR_DIV_BY_ZERO) return 15;
    if (evalBinI32(MIR_OP_SREM, 10, 0, out) != MIR_INTERP_ERR_DIV_BY_ZERO) return 16;
    if (evalBinI32(MIR_OP_UREM, 10, 0, out) != MIR_INTERP_ERR_DIV_BY_ZERO) return 17;
  }

  // Unary NEG, BITNOT, LNOT, COPY, SELECT, SELECT_CT
  {
    let mod = new MirModule();
    let fnName: String = "unary";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let px = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let negX = bld.appendInst1(MIR_OP_NEG, TY_MIR_I32, 0, 0, 0 as i64, 0, px);
    let notX = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, negX);
    let cp = bld.appendInst1(MIR_OP_COPY, TY_MIR_I32, 0, 0, 0 as i64, 0, notX);
    let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, px, c0);
    let invCond = bld.appendInst1(MIR_OP_LNOT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, cond);
    let sel = bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, invCond, cp, px);
    let selCt = bld.appendInst3(MIR_OP_SELECT_CT, TY_MIR_I32, 0, 0, 0 as i64, 0, cond, c0, sel);
    bld.setTermRet(bb0, selCt);

    let vm = new MirInterp(mod);
    // x = 5: neg = -5, ~(-5) = 4, cond = false, invCond = true, sel = 4, selCt = 4
    if (vm.call1(fn.id, 5 as i64) != MIR_INTERP_OK || vm.resultI32() != 4) return 18;
    // x = -5: cond = true -> selCt = 0
    if (vm.call1(fn.id, -5 as i64) != MIR_INTERP_OK || vm.resultI32() != 0) return 19;
  }

  // Signed i32 OVF_TRAP overflow check
  {
    let mod = new MirModule();
    let fnName: String = "ovf";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let pa = bld.addFuncParam(TY_MIR_I32);
    let pb = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let trapFlags = packInstFlags(OVF_TRAP, FP_STRICT, FPR_RNE, 0, 0, MO_RELAXED, MS_THREAD);
    let s = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, trapFlags, 0, 0 as i64, 0, pa, pb);
    bld.setTermRet(bb0, s);

    let vm = new MirInterp(mod);
    if (vm.call2(fn.id, 2147483647 as i64, 1 as i64) != MIR_INTERP_ERR_OVERFLOW) return 20;
    if (vm.call2(fn.id, 100 as i64, 23 as i64) != MIR_INTERP_OK || vm.resultI32() != 123) return 21;
  }

  // i64 arithmetic
  {
    let mod = new MirModule();
    let fnName: String = "i64ops";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I64);
    let bld = new MirBuilder(mod, fn);
    let pa = bld.addFuncParam(TY_MIR_I64);
    let pb = bld.addFuncParam(TY_MIR_I64);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let m = bld.appendInst2(MIR_OP_MUL, TY_MIR_I64, 0, 0, 0 as i64, 0, pa, pb);
    let c3 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I64, 0, 0, 3 as i64, 0);
    let s = bld.appendInst2(MIR_OP_SHL, TY_MIR_I64, 0, 0, 0 as i64, 0, m, c3);
    bld.setTermRet(bb0, s);

    let vm = new MirInterp(mod);
    let a: i64 = 1000000 as i64;
    let b: i64 = 3000000 as i64;
    if (vm.call2(fn.id, a, b) != MIR_INTERP_OK) return 22;
    if (vm.resultI64() != ((a * b) << (3 as i64))) return 23;
  }

  // All 10 ICMP condition codes
  if (evalICmpI32(MIR_CC_EQ, 5, 5) != 1 || evalICmpI32(MIR_CC_EQ, 5, 6) != 0) return 24;
  if (evalICmpI32(MIR_CC_NE, 5, 6) != 1 || evalICmpI32(MIR_CC_NE, 5, 5) != 0) return 25;
  if (evalICmpI32(MIR_CC_SLT, -1, 1) != 1 || evalICmpI32(MIR_CC_SLT, 1, -1) != 0) return 26;
  if (evalICmpI32(MIR_CC_SLE, -1, -1) != 1 || evalICmpI32(MIR_CC_SLE, 2, 1) != 0) return 27;
  if (evalICmpI32(MIR_CC_SGT, 1, -1) != 1 || evalICmpI32(MIR_CC_SGT, -1, 1) != 0) return 28;
  if (evalICmpI32(MIR_CC_SGE, 1, 1) != 1 || evalICmpI32(MIR_CC_SGE, -2, -1) != 0) return 29;
  if (evalICmpI32(MIR_CC_ULT, 1, -1) != 1 || evalICmpI32(MIR_CC_ULT, -1, 1) != 0) return 30;
  if (evalICmpI32(MIR_CC_ULE, -1, -1) != 1 || evalICmpI32(MIR_CC_ULE, -1, 1) != 0) return 31;
  if (evalICmpI32(MIR_CC_UGT, -1, 1) != 1 || evalICmpI32(MIR_CC_UGT, 1, -1) != 0) return 32;
  if (evalICmpI32(MIR_CC_UGE, -1, 1) != 1 || evalICmpI32(MIR_CC_UGE, 1, -1) != 0) return 33;

  return 0;
}

export function test_mir_interp_float_and_casts(): i32 {
  // f64 arithmetic: fadd, fsub, fmul, fdiv, frem, fma, fneg
  {
    let mod = new MirModule();
    let fnName: String = "f64_ops";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_F64);
    let bld = new MirBuilder(mod, fn);
    let pa = bld.addFuncParam(TY_MIR_F64);
    let pb = bld.addFuncParam(TY_MIR_F64);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let add = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, pa, pb);
    let sub = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, pa, pb);
    let mul = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, add, sub);
    let div = bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, mul, pb);
    let neg = bld.appendInst1(MIR_OP_FNEG, TY_MIR_F64, 0, 0, 0 as i64, 0, div);
    let c2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
    let fma = bld.appendInst3(MIR_OP_FMA, TY_MIR_F64, 0, 0, 0 as i64, 0, neg, c2, pa);
    let c5 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(5.0), 0);
    let rem = bld.appendInst2(MIR_OP_FREM, TY_MIR_F64, 0, 0, 0 as i64, 0, fma, c5);
    bld.setTermRet(bb0, rem);

    let vm = new MirInterp(mod);
    let a = 5.0;
    let b = 2.0;
    // add=7, sub=3, mul=21, div=10.5, neg=-10.5, fma=-21+5=-16, frem(-16, 5)=-1
    if (vm.call2(fn.id, f64ToBits(a), f64ToBits(b)) != MIR_INTERP_OK) return 1;
    if (!approxEq(vm.resultF64(), -1.0, 1e-12)) return 2;
  }

  // f32 CONST_FLOAT (stored as f64 bits in MIR) + FADD + FPEXT
  {
    let mod = new MirModule();
    let fnName: String = "f32_ops";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_F64);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let c1 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(1.5), 0);
    let c2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(2.25), 0);
    let s = bld.appendInst2(MIR_OP_FADD, TY_MIR_F32, 0, 0, 0 as i64, 0, c1, c2);
    let ext = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_FPEXT, 0 as i64, 0, s);
    bld.setTermRet(bb0, ext);

    let vm = new MirInterp(mod);
    if (vm.call0(fn.id) != MIR_INTERP_OK) return 3;
    if (!approxEq(vm.resultF64(), 3.75, 1e-6)) return 4;
  }

  // FCMP including NaN semantics
  {
    let mod = new MirModule();
    let fnName: String = "fcmp_fn";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let pa = bld.addFuncParam(TY_MIR_F64);
    let pb = bld.addFuncParam(TY_MIR_F64);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let eq = bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, pa, pb);
    let ne = bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, 0, pa, pb);
    let lt = bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, pa, pb);
    let eqI = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, eq);
    let neI = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, ne);
    let ltI = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, lt);
    let c2 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
    let c4 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 4 as i64, 0);
    let neB = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, neI, c2);
    let ltB = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, ltI, c4);
    let sum0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, eqI, neB);
    let sum1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, sum0, ltB);
    bld.setTermRet(bb0, sum1);

    let vm = new MirInterp(mod);
    // 1.0 < 2.0 -> ne(2) + lt(4) = 6
    if (vm.call2(fn.id, f64ToBits(1.0), f64ToBits(2.0)) != MIR_INTERP_OK || vm.resultI32() != 6) return 5;
    // NaN vs NaN -> only ne(2) is true
    let nanBits: i64 = (0x7ff8000000000001 as u64) as i64;
    if (vm.call2(fn.id, nanBits, nanBits) != MIR_INTERP_OK || vm.resultI32() != 2) return 6;
  }

  // Casts: SEXT, ZEXT, TRUNC, SITOFP, UITOFP, FPTOSI, FPTOUI, FPTRUNC, BITCAST
  {
    let mod = new MirModule();
    let fnName: String = "casts";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);

    let ci8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I8, 0, 0, -5 as i64, 0);
    let sext = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_SEXT, 0 as i64, 0, ci8);
    let cu8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U8, 0, 0, 251 as i64, 0);
    let zext = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, cu8);
    let cBig = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0x12345 as i64, 0);
    let tr = bld.appendInst1(MIR_OP_CAST, TY_MIR_U16, 0, CAST_TRUNC, 0 as i64, 0, cBig);
    let tr32 = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, tr);
    let sf = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_SITOFP, 0 as i64, 0, sext);
    let uf = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_UITOFP, 0 as i64, 0, cu8);
    let fsum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, sf, uf); // 246.0
    let f32v = bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_FPTRUNC, 0 as i64, 0, fsum);
    let si = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_FPTOSI, 0 as i64, 0, f32v);
    let ui = bld.appendInst1(MIR_OP_CAST, TY_MIR_U32, 0, CAST_FPTOUI, 0 as i64, 0, fsum);
    let bc = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_BITCAST, 0 as i64, 0, f32v);
    let bcBack = bld.appendInst1(MIR_OP_CAST, TY_MIR_F32, 0, CAST_BITCAST, 0 as i64, 0, bc);
    let bcInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_FPTOSI, 0 as i64, 0, bcBack);

    // sext(-5) + zext(251) + tr32(0x2345) + si(246) + ui(246) + bcInt(246) = 246 + 9029 + 738 = 10013
    let a0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, sext, zext);
    let a1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a0, tr32);
    let a2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a1, si);
    let a3 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a2, ui);
    let a4 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a3, bcInt);
    bld.setTermRet(bb0, a4);

    let vm = new MirInterp(mod);
    if (vm.call0(fn.id) != MIR_INTERP_OK) return 7;
    if (vm.resultI32() != 10013) return 8;
  }

  return 0;
}

export function test_mir_interp_control_flow_and_loops(): i32 {
  // Diamond branch with block param (phi)
  {
    let mod = new MirModule();
    let fnName: String = "abs_val";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let px = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let bbNeg = bld.addBlock(r);
    let bbPos = bld.addBlock(r);
    let bbMerge = bld.addBlock(r);
    let phi = bld.addBlockParam(bbMerge, TY_MIR_I32);

    bld.positionAtBlock(bb0);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let isNeg = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, px, c0);
    bld.setTermBr(bb0, isNeg, bbNeg, 0, 0, bbPos, 0, 0);

    bld.positionAtBlock(bbNeg);
    let nx = bld.appendInst1(MIR_OP_NEG, TY_MIR_I32, 0, 0, 0 as i64, 0, px);
    let aNeg = fn.pushArg(nx);
    bld.setTermJmp(bbNeg, bbMerge, aNeg, 1);

    bld.positionAtBlock(bbPos);
    let aPos = fn.pushArg(px);
    bld.setTermJmp(bbPos, bbMerge, aPos, 1);

    bld.positionAtBlock(bbMerge);
    bld.setTermRet(bbMerge, phi);

    let vm = new MirInterp(mod);
    if (vm.call1(fn.id, -42 as i64) != MIR_INTERP_OK || vm.resultI32() != 42) return 1;
    if (vm.call1(fn.id, 19 as i64) != MIR_INTERP_OK || vm.resultI32() != 19) return 2;
  }

  // Switch terminator
  {
    let mod = new MirModule();
    let fnName: String = "sw";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let px = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let bb1 = bld.addBlock(r);
    let bb2 = bld.addBlock(r);
    let bbDef = bld.addBlock(r);

    bld.positionAtBlock(bb0);
    let ss = fn.pushSwitchCase(10 as i64, bb1);
    fn.pushSwitchCase(20 as i64, bb2);
    bld.setTermSwitch(bb0, px, bbDef, ss, 2);

    bld.positionAtBlock(bb1);
    bld.setTermRet(bb1, bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 100 as i64, 0));
    bld.positionAtBlock(bb2);
    bld.setTermRet(bb2, bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 200 as i64, 0));
    bld.positionAtBlock(bbDef);
    bld.setTermRet(bbDef, bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, -1 as i64, 0));

    let vm = new MirInterp(mod);
    if (vm.call1(fn.id, 10 as i64) != MIR_INTERP_OK || vm.resultI32() != 100) return 3;
    if (vm.call1(fn.id, 20 as i64) != MIR_INTERP_OK || vm.resultI32() != 200) return 4;
    if (vm.call1(fn.id, 99 as i64) != MIR_INTERP_OK || vm.resultI32() != -1) return 5;
  }

  // Loop: sum(1..n)
  {
    let mod = new MirModule();
    let fnName: String = "sum_to";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let pn = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bbEntry = bld.addBlock(r);
    let bbHdr = bld.addBlock(r);
    let iP = bld.addBlockParam(bbHdr, TY_MIR_I32);
    let accP = bld.addBlockParam(bbHdr, TY_MIR_I32);
    let bbBody = bld.addBlock(r);
    let bbExit = bld.addBlock(r);

    bld.positionAtBlock(bbEntry);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let eArgs = fn.pushArg(c1);
    fn.pushArg(c0);
    bld.setTermJmp(bbEntry, bbHdr, eArgs, 2);

    bld.positionAtBlock(bbHdr);
    let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLE, 0 as i64, 0, iP, pn);
    bld.setTermBr(bbHdr, cond, bbBody, 0, 0, bbExit, 0, 0);

    bld.positionAtBlock(bbBody);
    let nextAcc = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, accP, iP);
    let nextI = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iP, c1);
    let bArgs = fn.pushArg(nextI);
    fn.pushArg(nextAcc);
    bld.setTermJmp(bbBody, bbHdr, bArgs, 2);

    bld.positionAtBlock(bbExit);
    bld.setTermRet(bbExit, accP);

    let vm = new MirInterp(mod);
    if (vm.call1(fn.id, 100 as i64) != MIR_INTERP_OK || vm.resultI32() != 5050) return 6;
  }

  // Loop: iterative fibonacci testing PARALLEL block-param copy (i, a, b) -> (i+1, b, a+b)
  {
    let mod = new MirModule();
    let fnName: String = "fib_iter";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let pn = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bbEntry = bld.addBlock(r);
    let bbHdr = bld.addBlock(r);
    let iP = bld.addBlockParam(bbHdr, TY_MIR_I32);
    let aP = bld.addBlockParam(bbHdr, TY_MIR_I32);
    let bP = bld.addBlockParam(bbHdr, TY_MIR_I32);
    let bbBody = bld.addBlock(r);
    let bbExit = bld.addBlock(r);

    bld.positionAtBlock(bbEntry);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
    let eArgs = fn.pushArg(c0);
    fn.pushArg(c0);
    fn.pushArg(c1);
    bld.setTermJmp(bbEntry, bbHdr, eArgs, 3);

    bld.positionAtBlock(bbHdr);
    let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iP, pn);
    bld.setTermBr(bbHdr, cond, bbBody, 0, 0, bbExit, 0, 0);

    bld.positionAtBlock(bbBody);
    let nextI = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iP, c1);
    let nextB = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, aP, bP);
    let bArgs = fn.pushArg(nextI);
    fn.pushArg(bP); // must read OLD bP before overwriting
    fn.pushArg(nextB);
    bld.setTermJmp(bbBody, bbHdr, bArgs, 3);

    bld.positionAtBlock(bbExit);
    bld.setTermRet(bbExit, aP);

    let vm = new MirInterp(mod);
    if (vm.call1(fn.id, 10 as i64) != MIR_INTERP_OK || vm.resultI32() != 55) return 7;
    if (vm.call1(fn.id, 15 as i64) != MIR_INTERP_OK || vm.resultI32() != 610) return 8;
  }

  // Loop: iterative factorial
  {
    let mod = new MirModule();
    let fnName: String = "fact_iter";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I64);
    let bld = new MirBuilder(mod, fn);
    let pn = bld.addFuncParam(TY_MIR_I64);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bbEntry = bld.addBlock(r);
    let bbHdr = bld.addBlock(r);
    let iP = bld.addBlockParam(bbHdr, TY_MIR_I64);
    let accP = bld.addBlockParam(bbHdr, TY_MIR_I64);
    let bbBody = bld.addBlock(r);
    let bbExit = bld.addBlock(r);

    bld.positionAtBlock(bbEntry);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I64, 0, 0, 1 as i64, 0);
    let eArgs = fn.pushArg(c1);
    fn.pushArg(c1);
    bld.setTermJmp(bbEntry, bbHdr, eArgs, 2);

    bld.positionAtBlock(bbHdr);
    let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLE, 0 as i64, 0, iP, pn);
    bld.setTermBr(bbHdr, cond, bbBody, 0, 0, bbExit, 0, 0);

    bld.positionAtBlock(bbBody);
    let nextAcc = bld.appendInst2(MIR_OP_MUL, TY_MIR_I64, 0, 0, 0 as i64, 0, accP, iP);
    let nextI = bld.appendInst2(MIR_OP_ADD, TY_MIR_I64, 0, 0, 0 as i64, 0, iP, c1);
    let bArgs = fn.pushArg(nextI);
    fn.pushArg(nextAcc);
    bld.setTermJmp(bbBody, bbHdr, bArgs, 2);

    bld.positionAtBlock(bbExit);
    bld.setTermRet(bbExit, accP);

    let vm = new MirInterp(mod);
    if (vm.call1(fn.id, 12 as i64) != MIR_INTERP_OK || vm.resultI64() != (479001600 as i64)) return 9;
  }

  // Unreachable terminator
  {
    let mod = new MirModule();
    let fnName: String = "unreach";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_VOID);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    bld.setTermUnreachable(bb0);
    let vm = new MirInterp(mod);
    if (vm.call0(fn.id) != MIR_INTERP_ERR_UNREACHABLE) return 10;
  }

  return 0;
}

export function test_mir_interp_calls_and_recursion(): i32 {
  let mod = new MirModule();

  // helper: double(x) = x * 2
  let dblName: String = "double";
  let fnDbl = makeSimpleFn(mod, dblName, TY_MIR_I32);
  {
    let bld = new MirBuilder(mod, fnDbl);
    let px = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let c2 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
    let res = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, px, c2);
    bld.setTermRet(bb0, res);
  }

  // caller: call_indirect(fnDbl, x) + direct call(fnDbl, 3)
  let callerName: String = "caller";
  let fnCaller = makeSimpleFn(mod, callerName, TY_MIR_I32);
  {
    let bld = new MirBuilder(mod, fnCaller);
    let px = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let fp = bld.appendInst0(MIR_OP_FN_ADDR, TY_MIR_I32, 0, fnDbl.id, fnDbl.id as i64, 0);
    let indRes = bld.appendInst2(MIR_OP_CALL_INDIRECT, TY_MIR_I32, 0, 0, 0 as i64, 0, fp, px);
    let c3 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 3 as i64, 0);
    let dirRes = bld.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, fnDbl.id, 0 as i64, 0, c3);
    let tot = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, indRes, dirRes);
    bld.setTermRet(bb0, tot);
  }

  // recursive fact(n)
  let factName: String = "fact_rec";
  let fnFact = makeSimpleFn(mod, factName, TY_MIR_I32);
  {
    let bld = new MirBuilder(mod, fnFact);
    let pn = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let bbBase = bld.addBlock(r);
    let bbRec = bld.addBlock(r);

    bld.positionAtBlock(bb0);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
    let le = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLE, 0 as i64, 0, pn, c1);
    bld.setTermBr(bb0, le, bbBase, 0, 0, bbRec, 0, 0);

    bld.positionAtBlock(bbBase);
    bld.setTermRet(bbBase, c1);

    bld.positionAtBlock(bbRec);
    let nm1 = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, pn, c1);
    let sub = bld.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, fnFact.id, 0 as i64, 0, nm1);
    let prod = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, pn, sub);
    bld.setTermRet(bbRec, prod);
  }

  // recursive fib(n)
  let fibName: String = "fib_rec";
  let fnFib = makeSimpleFn(mod, fibName, TY_MIR_I32);
  {
    let bld = new MirBuilder(mod, fnFib);
    let pn = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let bbBase = bld.addBlock(r);
    let bbRec = bld.addBlock(r);

    bld.positionAtBlock(bb0);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
    let c2 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
    let le = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLE, 0 as i64, 0, pn, c1);
    bld.setTermBr(bb0, le, bbBase, 0, 0, bbRec, 0, 0);

    bld.positionAtBlock(bbBase);
    bld.setTermRet(bbBase, pn);

    bld.positionAtBlock(bbRec);
    let nm1 = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, pn, c1);
    let nm2 = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, pn, c2);
    let r1 = bld.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, fnFib.id, 0 as i64, 0, nm1);
    let r2 = bld.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, fnFib.id, 0 as i64, 0, nm2);
    let sum = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, r1, r2);
    bld.setTermRet(bbRec, sum);
  }

  let vm = new MirInterp(mod);
  if (vm.callByName(callerName, 0 as i64*, 0) != MIR_INTERP_OK || vm.resultI32() != 6) return 1;
  if (vm.call1(fnCaller.id, 15 as i64) != MIR_INTERP_OK || vm.resultI32() != 36) return 2;
  if (vm.call1(fnFact.id, 7 as i64) != MIR_INTERP_OK || vm.resultI32() != 5040) return 3;
  if (vm.call1(fnFib.id, 10 as i64) != MIR_INTERP_OK || vm.resultI32() != 55) return 4;

  // Function not found
  let missing: String = "nope";
  if (vm.callByName(missing, 0 as i64*, 0) != MIR_INTERP_ERR_FN_NOT_FOUND) return 5;

  // Stack depth overflow limit
  vm.maxDepth = 4;
  if (vm.call1(fnFact.id, 10 as i64) != MIR_INTERP_ERR_STACK_OVERFLOW) return 6;
  vm.maxDepth = 256;

  // Step limit
  vm.maxSteps = 20;
  if (vm.call1(fnFib.id, 10 as i64) != MIR_INTERP_ERR_STEP_LIMIT) return 7;

  // One-shot helper
  let outRet: i64* = 0 as i64*;
  unsafe { outRet = alloc(8) as i64*; }
  let argBuf: i64* = 0 as i64*;
  unsafe {
    argBuf = alloc(8) as i64*;
    argBuf[0] = 6 as i64;
  }
  if (mirInterpCallByName(mod, factName, argBuf, 1, outRet) != MIR_INTERP_OK) return 8;
  unsafe { if ((outRet[0] as i32) != 720) return 9; }

  return 0;
}

export function test_mir_interp_stack_mem_globals_and_strings(): i32 {
  let mod = new MirModule();
  let sLit: String = "ModelScript!";
  let sid = mod.addString(sLit.data as usize, sLit.len as i32);
  let gName: String = "counter";
  let gid = mod.addGlobal(gName.data as usize, gName.len as i32, TY_MIR_I32, 1, 10 as i64, AS_GLOBAL, LINK_INTERNAL, 0);

  let fnName: String = "mem_test";
  let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);

  // Stack slot load/store
  let slot = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0);
  let c42 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 42 as i64, 0);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, c42);
  let sv = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, slot);

  // Global load, modify via GLOBAL_ADDR + STORE, read back via GLOBAL_LOAD
  let g0 = bld.appendInst0(MIR_OP_GLOBAL_LOAD, TY_MIR_I32, 0, gid, 0 as i64, 0);
  let gPlus = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, g0, sv); // 52
  let gAddr = bld.appendInst0(MIR_OP_GLOBAL_ADDR, TY_MIR_PTR_U8, 0, gid, 0 as i64, 0);
  bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, gAddr, gPlus);
  let g1 = bld.appendInst0(MIR_OP_GLOBAL_LOAD, TY_MIR_I32, 0, gid, 0 as i64, 0); // 52

  // String addr load byte 'S' at offset 5
  let strPtr = bld.appendInst0(MIR_OP_STR_ADDR, TY_MIR_PTR_U8, 0, sid, 0 as i64, 0);
  let c5 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 5 as i64, 0);
  let sBytePtr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 1, 0 as i64, 0, strPtr, c5);
  let sByte = bld.appendInst1(MIR_OP_LOAD, TY_MIR_U8, 0, 0, 0 as i64, 0, sBytePtr);
  let sByte32 = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, sByte); // 83 ('S')

  // mem.fill, mem.copy (overlapping), mem.zeroize
  let buf = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 0 as i64, 0);
  let cFill = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U8, 0, 0, 7 as i64, 0);
  let cLen8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 8 as i64, 0);
  bld.appendInst3(MIR_OP_MEM_FILL, TY_MIR_VOID, 0, 0, 0 as i64, 0, buf, cFill, cLen8);
  let bufOff2 = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 2, 0 as i64, 0, buf);
  bld.appendInst3(MIR_OP_MEM_COPY, TY_MIR_VOID, 0, 0, 0 as i64, 0, bufOff2, buf, cLen8);
  let cLen4 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 4 as i64, 0);
  bld.appendInst2(MIR_OP_MEM_ZEROIZE, TY_MIR_VOID, 0, 0, 0 as i64, 0, buf, cLen4);
  let bAfterZero = bld.appendInst1(MIR_OP_LOAD, TY_MIR_U8, 0, 0, 0 as i64, 0, buf); // 0
  let bufOff9 = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 9, 0 as i64, 0, buf);
  let bCopied = bld.appendInst1(MIR_OP_LOAD, TY_MIR_U8, 0, 0, 0 as i64, 0, bufOff9); // 7
  let bz32 = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, bAfterZero);
  let bc32 = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, bCopied);

  // Atomic store, load, CAS
  let aSlot = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0);
  let c11 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 11 as i64, 0);
  let c99 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 99 as i64, 0);
  bld.appendInst2(MIR_OP_ATOMIC_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, aSlot, c11);
  let casOld = bld.appendInst3(MIR_OP_ATOMIC_CAS, TY_MIR_I32, 0, 0, 0 as i64, 0, aSlot, c11, c99);
  let aNew = bld.appendInst1(MIR_OP_ATOMIC_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, aSlot);

  // mem.grow by 0 returns current pages (4+)
  let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let pages = bld.appendInst1(MIR_OP_MEM_GROW, TY_MIR_I32, 0, 0, 0 as i64, 0, c0);
  bld.appendInst1(MIR_OP_GLOBAL_STORE, TY_MIR_VOID, 0, gid, 0 as i64, 0, g1);

  // Combine: g1(52) + sByte32(83) + bz32(0) + bc32(7) + casOld(11) + aNew(99) + pages(4) = 256
  let t0 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, g1, sByte32);
  let t1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t0, bz32);
  let t2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t1, bc32);
  let t3 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t2, casOld);
  let t4 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t3, aNew);
  let t5 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t4, pages);
  bld.setTermRet(bb0, t5);

  let vm = new MirInterp(mod);
  if (vm.call0(fn.id) != MIR_INTERP_OK) return 1;
  if (vm.resultI32() != 256) return 2;
  if (vm.readGlobalI32(gid) != 52) return 3;

  // Reset restores global to initial value
  vm.reset();
  if (vm.readGlobalI32(gid) != 10) return 4;

  // OOB memory load check
  let mod2 = new MirModule();
  let oobName: String = "oob";
  let fn2 = makeSimpleFn(mod2, oobName, TY_MIR_I32);
  let bld2 = new MirBuilder(mod2, fn2);
  let r2 = bld2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = bld2.addBlock(r2);
  let badPtr = bld2.appendInst0(MIR_OP_CONST_INT, TY_MIR_PTR_U8, 0, 0, 99999999 as i64, 0);
  let badLd = bld2.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, badPtr);
  bld2.setTermRet(bb2, badLd);
  let vm2 = new MirInterp(mod2);
  if (vm2.call0(fn2.id) != MIR_INTERP_ERR_OOB_MEM) return 5;

  return 0;
}

export function test_mir_interp_structs_arrays_gc_and_builtins(): i32 {
  // Struct with mixed field types (i32 @ 0, f64 @ 8) via FIELD_ADDR
  {
    let mod = new MirModule();
    let sName: String = "Pair";
    let sid = mod.addStruct(sName.data as usize, sName.len as i32, 16, 8, REPR_DEFAULT, 1);
    let fx: String = "x";
    let fy: String = "y";
    mod.addStructField(sid, fx.data as usize, fx.len as i32, TY_MIR_I32, 0, 4);
    mod.addStructField(sid, fy.data as usize, fy.len as i32, TY_MIR_F64, 8, 8);

    let fnName: String = "struct_test";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_F64);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);

    let st = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 0 as i64, 0);
    let px = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, st);
    let py = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0, st);
    let cx = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 12 as i64, 0);
    let cy = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(3.5), 0);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, px, cx);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, py, cy);
    let lx = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, px);
    let ly = bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, py);
    let lxf = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_SITOFP, 0 as i64, 0, lx);
    let sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, lxf, ly);
    bld.setTermRet(bb0, sum);

    let vm = new MirInterp(mod);
    if (vm.call0(fn.id) != MIR_INTERP_OK) return 1;
    if (!approxEq(vm.resultF64(), 15.5, 1e-12)) return 2;
  }

  // Array write + sum loop via INDEX_ADDR
  {
    let mod = new MirModule();
    let fnName: String = "arr_sum";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let pn = bld.addFuncParam(TY_MIR_I32);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bbEntry = bld.addBlock(r);
    let bbW = bld.addBlock(r);
    let wi = bld.addBlockParam(bbW, TY_MIR_I32);
    let bbWBody = bld.addBlock(r);
    let bbR = bld.addBlock(r);
    let ri = bld.addBlockParam(bbR, TY_MIR_I32);
    let rAcc = bld.addBlockParam(bbR, TY_MIR_I32);
    let bbRBody = bld.addBlock(r);
    let bbExit = bld.addBlock(r);

    bld.positionAtBlock(bbEntry);
    let arr = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 64, 0 as i64, 0);
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
    let wa = fn.pushArg(c0);
    bld.setTermJmp(bbEntry, bbW, wa, 1);

    bld.positionAtBlock(bbW);
    let wCond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, wi, pn);
    let rInit = fn.pushArg(c0);
    fn.pushArg(c0);
    bld.setTermBr(bbW, wCond, bbWBody, 0, 0, bbR, rInit, 2);

    bld.positionAtBlock(bbWBody);
    let wPtr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, arr, wi);
    let sq = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, wi, wi);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, wPtr, sq);
    let wiNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, wi, c1);
    let wBack = fn.pushArg(wiNext);
    bld.setTermJmp(bbWBody, bbW, wBack, 1);

    bld.positionAtBlock(bbR);
    let rCond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, ri, pn);
    bld.setTermBr(bbR, rCond, bbRBody, 0, 0, bbExit, 0, 0);

    bld.positionAtBlock(bbRBody);
    let rPtr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, arr, ri);
    let elem = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, rPtr);
    let accNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, rAcc, elem);
    let riNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, ri, c1);
    let rBack = fn.pushArg(riNext);
    fn.pushArg(accNext);
    bld.setTermJmp(bbRBody, bbR, rBack, 2);

    bld.positionAtBlock(bbExit);
    bld.setTermRet(bbExit, rAcc);

    let vm = new MirInterp(mod);
    // sum(i^2 for i in 0..9) = 0+1+4+9+16+25+36+49+64+81 = 285
    if (vm.call1(fn.id, 10 as i64) != MIR_INTERP_OK || vm.resultI32() != 285) return 3;
  }

  // GC object allocation, field get, field set
  {
    let mod = new MirModule();
    let sName: String = "Box";
    let sid = mod.addStruct(sName.data as usize, sName.len as i32, 16, 8, REPR_DEFAULT, 0);
    let gRefTy = mod.internGcRefType(sid);
    let fnName: String = "gc_test";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_I32);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);

    let c10 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 10 as i64, 0);
    let c20 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 20 as i64, 0);
    let c5 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 5 as i64, 0);
    let obj = bld.appendInst2(MIR_OP_GC_NEW, gRefTy, 0, sid, 0 as i64, 0, c10, c20);
    let f0 = bld.appendInst1(MIR_OP_GC_GET, TY_MIR_I32, 0, 0, 0 as i64, 0, obj);
    let f0p5 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, f0, c5);
    bld.appendInst2(MIR_OP_GC_SET, TY_MIR_VOID, 0, 0, 0 as i64, 0, obj, f0p5);
    let f0New = bld.appendInst1(MIR_OP_GC_GET, TY_MIR_I32, 0, 0, 0 as i64, 0, obj);
    let f1 = bld.appendInst1(MIR_OP_GC_GET, TY_MIR_I32, 0, 1, 0 as i64, 0, obj);
    let sum = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, f0New, f1);
    bld.setTermRet(bb0, sum);

    let vm = new MirInterp(mod);
    if (vm.call0(fn.id) != MIR_INTERP_OK || vm.resultI32() != 35) return 4;
  }

  // Heap slot (imm64 == 2) survives return
  {
    let mod = new MirModule();
    let mkName: String = "mk_heap";
    let fnMk = makeSimpleFn(mod, mkName, TY_MIR_PTR_U8);
    let bld = new MirBuilder(mod, fnMk);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let hp = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 8, 2 as i64, 0);
    let c77 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 77 as i64, 0);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, hp, c77);
    bld.setTermRet(bb0, hp);

    let vm = new MirInterp(mod);
    if (vm.call0(fnMk.id) != MIR_INTERP_OK) return 5;
    let ptr = vm.resultI32();
    if (vm.readMemI32(ptr) != 77) return 6;
  }

  // Math builtins + trap builtin
  {
    let mod = new MirModule();
    let fnName: String = "math_builtins";
    let fn = makeSimpleFn(mod, fnName, TY_MIR_F64);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let c9 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(9.0), 0);
    let cm2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(-2.7), 0);
    let sq = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_SQRT, 0 as i64, 0, c9);      // 3.0
    let ab = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_ABS, 0 as i64, 0, cm2);      // 2.7
    let fl = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_FLOOR, 0 as i64, 0, cm2);    // -3.0
    let ce = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_CEIL, 0 as i64, 0, cm2);     // -2.0
    let tr = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_TRUNC, 0 as i64, 0, cm2);    // -2.0
    let nr = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_NEAREST, 0 as i64, 0, ab);   // 3.0
    let mn = bld.appendInst2(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_MIN, 0 as i64, 0, fl, ce);   // -3.0
    let mx = bld.appendInst2(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_MAX, 0 as i64, 0, tr, nr);   // 3.0
    let cs = bld.appendInst2(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_COPYSIGN, 0 as i64, 0, sq, cm2); // -3.0
    // 3.0 + (-3.0) + 3.0 + (-3.0) = 0.0 -> wait let's combine meaningfully: sq(3) + mx(3) - mn(-3) - cs(-3) = 12
    let s0 = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, sq, mx);
    let s1 = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, s0, mn);
    let s2 = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, s1, cs);
    bld.setTermRet(bb0, s2);

    let trapName: String = "do_trap";
    let fnTrap = makeSimpleFn(mod, trapName, TY_MIR_VOID);
    let bldT = new MirBuilder(mod, fnTrap);
    let rt = bldT.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bbt = bldT.addBlock(rt);
    bldT.appendInst0(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_TRAP, 0 as i64, 0);
    bldT.setTermRet(bbt, -1);

    let vm = new MirInterp(mod);
    if (vm.call0(fn.id) != MIR_INTERP_OK) return 7;
    if (!approxEq(vm.resultF64(), 12.0, 1e-12)) return 8;
    if (vm.call0(fnTrap.id) != MIR_INTERP_ERR_TRAP) return 9;
  }

  return 0;
}
