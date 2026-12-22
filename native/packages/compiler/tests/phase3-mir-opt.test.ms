// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 Round 1 MIR Optimizer Unit Tests:
// - SROA + Mem2Reg promotion
// - SCCP constant folding, algebraic simplification, strength reduction, OVF_TRAP & SEC_SECRET safety
// - GVN + redundant load elimination + IF_VOLATILE preservation
// - LICM invariant hoisting into loop preheader
// - TailRec-to-Loop, single-block inlining with LocTable inlinedFrom, DCE, full optimizeMir round-trip
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../src/ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import { mirStructuralEqual, parseMir } from "../src/ir/mir-parse";
import { printMir } from "../src/ir/mir-print";
import {
  AS_STACK,
  CC_DEFAULT,
  EFF_ALL,
  IF_VOLATILE,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_CC_EQ,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_CALL,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FIELD_ADDR,
  MIR_OP_ICMP,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  OVF_TRAP,
  REG_SEQ,
  SEC_SECRET,
  TERM_BR,
  TERM_JMP,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_U32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { verifyMir } from "../src/ir/mir-verify";
import { mirRunFuncDce } from "../src/passes/mir-opt/mir-dce";
import { mirRunGvn } from "../src/passes/mir-opt/mir-gvn";
import { mirRunInline, mirRunTailRecToLoop } from "../src/passes/mir-opt/mir-inline";
import { mirRunLicm } from "../src/passes/mir-opt/mir-licm";
import { mirRunMem2Reg } from "../src/passes/mir-opt/mir-mem2reg";
import { optimizeMir } from "../src/passes/mir-opt/mir-opt";
import { mirRunSccp } from "../src/passes/mir-opt/mir-sccp";
import { mirRunSroa } from "../src/passes/mir-opt/mir-sroa";

function countOp(fn: MirFunc, op: i32): i32 {
  let c = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == op) c += 1;
        ii = fn.instNext[ii];
      }
    }
  }
  return c;
}

export function test_mir_sroa_and_mem2reg(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "sroa_fn" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let p = bld.addFuncParam(TY_MIR_I32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let agg = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0);
  let fx = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, agg);
  let fy = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, agg);
  bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, fx, p);
  let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 5 as i64, 0);
  bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, fy, c1);
  let lx = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, fx);
  let ly = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, fy);
  let sum = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, lx, ly);
  bld.setTermRet(bb0, sum);

  if (verifyMir(mod, null) != 0) return 1;
  if (mirRunSroa(mod, fn) != 1) return 2;
  if (verifyMir(mod, null) != 0) return 3;
  if (countOp(fn, MIR_OP_FIELD_ADDR) != 0) return 4;
  if (mirRunMem2Reg(mod, fn) < 2) return 5;
  if (verifyMir(mod, null) != 0) return 6;
  if (countOp(fn, MIR_OP_STACK_LOAD) != 0) return 7;
  if (countOp(fn, MIR_OP_STACK_STORE) != 0) return 8;
  if (countOp(fn, MIR_OP_STACK_SLOT) != 0) return 9;
  return 0;
}

export function test_mir_sccp_strength_reduction_and_secret(): i32 {
  let err = new ByteBuffer(256);
  let mod = new MirModule();
  let fn = new MirFunc(0, "sccp_fn" as usize, 7, TY_MIR_VOID, TY_MIR_U32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let x = bld.addFuncParam(TY_MIR_U32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let c8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 8 as i64, 0);
  let c4 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 4 as i64, 0);
  let c16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, 0);
  let m = bld.appendInst2(MIR_OP_MUL, TY_MIR_U32, 0, 0, 0 as i64, 0, x, c8);
  let d = bld.appendInst2(MIR_OP_UDIV, TY_MIR_U32, 0, 0, 0 as i64, 0, m, c4);
  let u = bld.appendInst2(MIR_OP_UREM, TY_MIR_U32, 0, 0, 0 as i64, 0, d, c16);
  let trapAdd = bld.appendInst2(MIR_OP_ADD, TY_MIR_U32, OVF_TRAP, 0, 0 as i64, 0, u, c8);
  let f1 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.5), 0);
  let f2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.5), 0);
  let _fsum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, f1, f2);
  // Constant branch folding
  let cTrue = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, 0);
  let bb1 = bld.addBlock(r);
  let bb2 = bld.addBlock(r);
  bld.setTermBr(bb0, cTrue, bb1, 0, 0, bb2, 0, 0);
  bld.setTermRet(bb1, trapAdd);
  bld.setTermRet(bb2, c8);

  if (verifyMir(mod, err) != 0) return 1;
  if (mirRunSccp(mod, fn) < 4) return 2;
  if (verifyMir(mod, err) != 0) return 3;
  if (countOp(fn, MIR_OP_SHL) != 1) return 4;
  if (countOp(fn, MIR_OP_LSHR) != 1) return 5;
  if (countOp(fn, MIR_OP_AND) != 1) return 6;
  if (countOp(fn, MIR_OP_FADD) != 0) return 7;
  unsafe { if (fn.blkTermOp[bb0] != TERM_JMP) return 8; }
  // OVF_TRAP add must be preserved
  if (countOp(fn, MIR_OP_ADD) != 1) return 9;

  // Secret select.ct must NOT be folded away or leak into a branch
  let mod2 = new MirModule();
  let fn2 = new MirFunc(0, "sec_fn" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod2.addFunc(fn2);
  let bld2 = new MirBuilder(mod2, fn2);
  let sc = bld2.addFuncParam(TY_MIR_BOOL);
  let sa = bld2.addFuncParam(TY_MIR_I32);
  let sb = bld2.addFuncParam(TY_MIR_I32);
  bld2.setValMeta(sc, 0, 0, 0, SEC_SECRET, 0);
  let r2 = bld2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let sbb = bld2.addBlock(r2);
  let sel = bld2.appendInst3(MIR_OP_SELECT_CT, TY_MIR_I32, 0, 0, 0 as i64, 0, sc, sa, sb);
  bld2.setTermRet(sbb, sel);
  mirRunSccp(mod2, fn2);
  if (verifyMir(mod2, err) != 0) return 10;
  if (countOp(fn2, MIR_OP_SELECT_CT) != 1) return 11;
  return 0;
}

export function test_mir_gvn_and_volatile_preservation(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "gvn_fn" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let a = bld.addFuncParam(TY_MIR_I32);
  let b = bld.addFuncParam(TY_MIR_I32);
  let ptr = bld.addFuncParam(TY_MIR_PTR_U8);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let s1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b);
  let s2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, b, a);
  let v1 = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, IF_VOLATILE, 0, 0 as i64, 0, ptr);
  let v2 = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, IF_VOLATILE, 0, 0 as i64, 0, ptr);
  let t1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s1, s2);
  let t2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, v1, v2);
  let out = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t1, t2);
  bld.setTermRet(bb0, out);

  if (verifyMir(mod, null) != 0) return 1;
  if (mirRunGvn(mod, fn) != 1) return 2; // commutative s2 == s1 eliminated; volatile loads kept!
  if (verifyMir(mod, null) != 0) return 3;
  if (countOp(fn, MIR_OP_LOAD) != 2) return 4;
  return 0;
}

export function test_mir_licm(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "licm_fn" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let n = bld.addFuncParam(TY_MIR_I32);
  let k = bld.addFuncParam(TY_MIR_I32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = bld.addBlock(r);
  let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let hdr = bld.addBlock(r);
  let body = bld.addBlock(r);
  let exit = bld.addBlock(r);
  bld.setTermJmp(pre, hdr, 0, 0);

  bld.positionAtBlock(hdr);
  let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, n, c0);
  bld.setTermBr(hdr, cond, exit, 0, 0, body, 0, 0);

  bld.positionAtBlock(body);
  let inv = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, k, c1);
  let _inv2 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, inv, k);
  bld.setTermJmp(body, hdr, 0, 0);

  bld.positionAtBlock(exit);
  bld.setTermRet(exit, c0);

  if (verifyMir(mod, null) != 0) return 1;
  unsafe {
    let preInstsBefore = fn.blkInstCount[pre];
    let hoisted = mirRunLicm(mod, fn);
    if (hoisted < 2) return 2;
    if (fn.blkInstCount[pre] <= preInstsBefore) return 3;
  }
  if (verifyMir(mod, null) != 0) return 4;
  return 0;
}

export function test_mir_tailrec_inline_dce_and_roundtrip(): i32 {
  let err = new ByteBuffer(256);
  let mod = new MirModule();
  let locCallee = mod.addLoc(1, 10, 1, -1);
  let locCall = mod.addLoc(1, 20, 5, -1);

  // fn 0: small single-block callee: inc(x) = x + 1
  let callee = new MirFunc(0, "inc" as usize, 3, TY_MIR_VOID, TY_MIR_I32, LINK_INTERNAL, CC_DEFAULT, EFF_ALL);
  mod.addFunc(callee);
  let cb = new MirBuilder(mod, callee);
  let cx = cb.addFuncParam(TY_MIR_I32);
  let cr = cb.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let cbb = cb.addBlock(cr);
  let c1 = cb.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, locCallee);
  let cres = cb.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, locCallee, cx, c1);
  cb.setTermRet(cbb, cres);

  // fn 1: self-tail-recursive sumdown(n, acc) calling inc(acc)
  let fn = new MirFunc(1, "sumdown" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let fb = new MirBuilder(mod, fn);
  let n = fb.addFuncParam(TY_MIR_I32);
  let acc = fb.addFuncParam(TY_MIR_I32);
  let fr = fb.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = fb.addBlock(fr);
  let z = fb.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, locCall);
  let _dead = fb.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, locCall, n, z);
  let cmp = fb.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, locCall, n, z);
  let bbDone = fb.addBlock(fr);
  let bbRec = fb.addBlock(fr);
  fb.setTermBr(bb0, cmp, bbDone, 0, 0, bbRec, 0, 0);
  fb.setTermRet(bbDone, acc);

  fb.positionAtBlock(bbRec);
  let one = fb.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, locCall);
  let n1 = fb.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, locCall, n, one);
  let incCall = fb.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, 0, 0 as i64, locCall, acc);
  let recCall = fb.appendInst2(MIR_OP_CALL, TY_MIR_I32, 0, 1, 0 as i64, locCall, n1, incCall);
  fb.setTermRet(bbRec, recCall);

  if (verifyMir(mod, err) != 0) return 1;
  if (mirRunTailRecToLoop(mod, fn) != 1) return 2;
  if (mirRunInline(mod, fn) != 1) return 3;
  if (countOp(fn, MIR_OP_CALL) != 0) return 4;
  // Verify inlinedFrom LocEntry recorded
  let foundInlined = false;
  for (let li = 1; li < mod.locCount; li += 1) {
    unsafe {
      if (mod.locInlinedFrom[li] == locCall) {
        foundInlined = true;
        break;
      }
    }
  }
  if (!foundInlined) return 5;
  if (mirRunFuncDce(mod, fn) < 1) return 6;
  if (verifyMir(mod, err) != 0) return 7;
  mirAnalyzeFunc(fn);
  unsafe { if (fn.blkLoopDepth[bbRec] != 1) return 8; }
  computeFuncCanonicalHash(mod, fn);

  // Full optimizeMir + round-trip check
  if (optimizeMir(mod, 2, true, err) != 0) return 9;
  let txt = printMir(mod);
  let parsed = parseMir(txt.data as usize, txt.len as i32, err);
  if (parsed == null) return 10;
  let pm = parsed;
  if (verifyMir(pm, err) != 0) return 11;
  if (!mirStructuralEqual(mod, pm, err)) return 12;

  let _keep = AS_STACK;
  if (_keep < 0) return 0;
  return 0;
}
