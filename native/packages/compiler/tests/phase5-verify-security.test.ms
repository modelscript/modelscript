// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 5 Round 1 Unit Tests:
// - Full Octagon Farkas certificate extraction (hyps + slack + verifyOctFarkasCert)
// - Exact integer-cleared LRA Farkas certificate extraction (verifyLraIntFarkasCert)
// - Constant-time & taint security lattice (stack.slot, index.addr, sdiv, declassify, select.ct/mem.zeroize survival)
// - Real MIR translation validation (proved linear, unvalidated nonlinear, mismatch mutated)
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { BUILTIN_CT_DECLASSIFY_I32 } from "../src/ir/types";
import { MirFunc, MirModule } from "../src/ir/mir";
import { MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import {
  AS_STACK,
  CC_DEFAULT,
  EFF_ALL,
  IF_CONST_TIME,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_INT,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_SDIV,
  MIR_OP_SELECT_CT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_SUB,
  REG_SEQ,
  SEC_SECRET,
  TY_MIR_BOOL,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { verifyOctFarkasCert, verifyLraIntFarkasCert } from "../src/verify/cert";
import { LRA_OP_GE, LRA_UNSAT, LraTableau } from "../src/verify/lra";
import { Octagon } from "../src/verify/octagon";
import { optimizeMir } from "../src/passes/mir-opt/mir-opt";
import { mirAnalyzeSecurity } from "../src/passes/mir-opt/mir-security";
import { snapshotMirBeforeOpt, verifyMirAfterOpt } from "../src/passes/mir-opt/mir-verify-opt";

function countMirOp(fn: MirFunc, op: i32): i32 {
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

export function test_octagon_full_cert_extraction(): i32 {
  let oct = new Octagon(8);
  let va = oct.internVar("a");
  let vb = oct.internVar("b");
  let vc = oct.internVar("c");
  let vd = oct.internVar("d");
  // a < b, b < c, c < d, and negated goal d <= a
  oct.addDiff(va, vb, -1);
  oct.addDiff(vb, vc, -1);
  oct.addDiff(vc, vd, -1);
  oct.addDiff(vd, va, 0);
  if (oct.close()) return 1;
  unsafe {
    let rhsBox = alloc(4 as usize) as i32*;
    let terms = oct.extractVerifiedFarkas(rhsBox);
    if (terms == null) return 2;
    if (oct.lastSlack != 0) return 3;
    if (rhsBox[0] >= 0) return 4;
    if (!verifyOctFarkasCert(oct.hypI, oct.hypJ, oct.hypC, oct.hypCount, oct.varCount, terms, oct.lastSlack, rhsBox)) {
      return 5;
    }
  }
  return 0;
}

export function test_lra_int_farkas_cert_extraction(): i32 {
  // Case 1: a >= 1, b >= 2, c >= 3, and negated goal a + b + c <= 5
  let tab1 = new LraTableau();
  let ia = tab1.internVar("a");
  let ib = tab1.internVar("b");
  let ic = tab1.internVar("c");
  unsafe {
    let c1 = alloc(24 as usize) as f64*;
    c1[0] = 1.0; c1[1] = 0.0; c1[2] = 0.0;
    if (!tab1.addConstraint(c1, 3, LRA_OP_GE, 1.0)) return 1;
    c1[0] = 0.0; c1[1] = 1.0; c1[2] = 0.0;
    if (!tab1.addConstraint(c1, 3, LRA_OP_GE, 2.0)) return 2;
    c1[0] = 0.0; c1[1] = 0.0; c1[2] = 1.0;
    if (!tab1.addConstraint(c1, 3, LRA_OP_GE, 3.0)) return 3;
    c1[0] = -1.0; c1[1] = -1.0; c1[2] = -1.0;
    if (!tab1.addConstraint(c1, 3, LRA_OP_GE, -5.0)) return 4;
  }
  if (tab1.check(64) != LRA_UNSAT) return 5;
  if (!tab1.verifyUnsatCert()) return 6;
  let d1 = tab1.extractIntFarkasCert();
  if (d1 == null) return 7;
  if (!verifyLraIntFarkasCert(d1)) return 8;
  if (ia < 0 || ib < 0 || ic < 0) return 9;

  // Case 2: x >= 2, y >= 3, and negated goal 2x + 3y <= 12
  let tab2 = new LraTableau();
  tab2.internVar("x");
  tab2.internVar("y");
  unsafe {
    let c2 = alloc(16 as usize) as f64*;
    c2[0] = 1.0; c2[1] = 0.0;
    if (!tab2.addConstraint(c2, 2, LRA_OP_GE, 2.0)) return 10;
    c2[0] = 0.0; c2[1] = 1.0;
    if (!tab2.addConstraint(c2, 2, LRA_OP_GE, 3.0)) return 11;
    c2[0] = -2.0; c2[1] = -3.0;
    if (!tab2.addConstraint(c2, 2, LRA_OP_GE, -12.0)) return 12;
  }
  if (tab2.check(64) != LRA_UNSAT) return 13;
  if (!tab2.verifyUnsatCert()) return 14;
  let d2 = tab2.extractIntFarkasCert();
  if (d2 == null) return 15;
  if (!verifyLraIntFarkasCert(d2)) return 16;
  return 0;
}

export function test_mir_security_lattice_and_ct_preservation(): i32 {
  // 1. Valid CT function: secret flows through select.ct + mem.zeroize; survives opt level 2.
  let modOk = new MirModule();
  let fOk = new MirFunc(0, "ct_ok" as usize, 5, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modOk.addFunc(fOk);
  let bOk = new MirBuilder(modOk, fOk);
  let pCond = bOk.addFuncParam(TY_MIR_BOOL);
  let pA = bOk.addFuncParam(TY_MIR_I32);
  let pB = bOk.addFuncParam(TY_MIR_I32);
  let pBuf = bOk.addFuncParam(TY_MIR_PTR_U8);
  let pLen = bOk.addFuncParam(TY_MIR_I32);
  fOk.setValSecLabel(pCond, SEC_SECRET as u8);
  fOk.setValSecLabel(pA, SEC_SECRET as u8);
  let rOk = bOk.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bOk.addBlock(rOk);
  bOk.positionAtBlock(bb0);
  let sel = bOk.appendInst3(MIR_OP_SELECT_CT, TY_MIR_I32, IF_CONST_TIME, 0, 0 as i64, 0, pCond, pA, pB);
  bOk.appendInst2(MIR_OP_MEM_ZEROIZE, TY_MIR_VOID, IF_CONST_TIME, 0, 0 as i64, 0, pBuf, pLen);
  let dec = bOk.appendInst1(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_CT_DECLASSIFY_I32, 0 as i64, 0, sel);
  bOk.setTermRet(bb0, dec);
  mirAnalyzeFunc(fOk);
  let errOk = new ByteBuffer(128);
  if (mirAnalyzeSecurity(modOk, fOk, errOk) != 0) return 1;
  if (((fOk.getValSecLabel(dec) as i32) & SEC_SECRET) != 0) return 2;
  if (optimizeMir(modOk, 2, true, errOk) != 0) return 3;
  if (countMirOp(fOk, MIR_OP_SELECT_CT) != 1) return 4;
  if (countMirOp(fOk, MIR_OP_MEM_ZEROIZE) != 1) return 5;

  // 2. Reject secret branch propagated through stack.slot.
  let modBr = new MirModule();
  let fBr = new MirFunc(0, "bad_br" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modBr.addFunc(fBr);
  let bBr = new MirBuilder(modBr, fBr);
  let bs = bBr.addFuncParam(TY_MIR_I32);
  fBr.setValSecLabel(bs, SEC_SECRET as u8);
  let rBr = bBr.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let s0 = bBr.addBlock(rBr);
  let s1 = bBr.addBlock(rBr);
  let s2 = bBr.addBlock(rBr);
  bBr.positionAtBlock(s0);
  let slotPtrTy = modBr.internPtrType(TY_MIR_I32, AS_STACK);
  let slot = bBr.appendInst0(MIR_OP_STACK_SLOT, slotPtrTy, 0, 0, 0 as i64, 0);
  bBr.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, bs);
  let ld = bBr.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, slot);
  let z = bBr.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let cmp = bBr.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, ld, z);
  bBr.setTermBr(s0, cmp, s1, 0, 0, s2, 0, 0);
  bBr.positionAtBlock(s1);
  bBr.setTermRet(s1, z);
  bBr.positionAtBlock(s2);
  bBr.setTermRet(s2, z);
  mirAnalyzeFunc(fBr);
  if (mirAnalyzeSecurity(modBr, fBr, null) == 0) return 6;

  // 3. Reject secret index.addr and secret sdiv.
  let modOp = new MirModule();
  let fOp = new MirFunc(0, "bad_op" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modOp.addFunc(fOp);
  let bOp = new MirBuilder(modOp, fOp);
  let opPtr = bOp.addFuncParam(TY_MIR_PTR_U8);
  let opSec = bOp.addFuncParam(TY_MIR_I32);
  fOp.setValSecLabel(opSec, SEC_SECRET as u8);
  let rOp = bOp.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let o0 = bOp.addBlock(rOp);
  bOp.positionAtBlock(o0);
  bOp.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, opPtr, opSec);
  let c2 = bOp.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let dv = bOp.appendInst2(MIR_OP_SDIV, TY_MIR_I32, 0, 0, 0 as i64, 0, opSec, c2);
  bOp.setTermRet(o0, dv);
  mirAnalyzeFunc(fOp);
  if (mirAnalyzeSecurity(modOp, fOp, null) < 2) return 7;

  return 0;
}

export function test_mir_translation_validation(): i32 {
  // 1. Linear function: (x + 0) + (y - y) -> proved across opt level 2
  let mod = new MirModule();
  let fLin = new MirFunc(0, "lin_fn" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fLin);
  let b1 = new MirBuilder(mod, fLin);
  let lx = b1.addFuncParam(TY_MIR_I32);
  let ly = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let c0 = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let t1 = b1.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, lx, c0);
  let t2 = b1.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, ly, ly);
  let sum = b1.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t1, t2);
  b1.setTermRet(bb1, sum);
  mirAnalyzeFunc(fLin);

  let snap1 = snapshotMirBeforeOpt(mod);
  let err1 = new ByteBuffer(128);
  if (optimizeMir(mod, 2, true, err1) != 0) return 1;
  if (verifyMirAfterOpt(mod, snap1, err1) != 0) return 2;
  if (snap1.provedCount != 1 || snap1.mismatchCount != 0) return 3;

  // 2. Deliberate mismatch detection: snapshot x + 1, mutate op to x - 1
  let modBad = new MirModule();
  let fBad = new MirFunc(0, "bad_fn" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modBad.addFunc(fBad);
  let b2 = new MirBuilder(modBad, fBad);
  let bx = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  b2.positionAtBlock(bb2);
  let c1 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let addInst = b2.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, bx, c1);
  b2.setTermRet(bb2, addInst);
  mirAnalyzeFunc(fBad);

  let snap2 = snapshotMirBeforeOpt(modBad);
  // Mutate the ADD instruction opcode to SUB
  unsafe {
    let mutIi = fBad.valDefInst[addInst];
    fBad.instOp[mutIi] = MIR_OP_SUB as u8;
  }
  if (verifyMirAfterOpt(modBad, snap2, null) != 1) return 4;
  if (snap2.mismatchCount != 1) return 5;

  // 3. Nonlinear function: x * y mutated to x * x -> MUST return unvalidated (never falsely proved)
  let modNl = new MirModule();
  let fNl = new MirFunc(0, "nl_fn" as usize, 5, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modNl.addFunc(fNl);
  let b3 = new MirBuilder(modNl, fNl);
  let nx = b3.addFuncParam(TY_MIR_I32);
  let ny = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  let prod = b3.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, nx, ny);
  b3.setTermRet(bb3, prod);
  mirAnalyzeFunc(fNl);

  let snap3 = snapshotMirBeforeOpt(modNl);
  unsafe {
    let prodIi = fNl.valDefInst[prod];
    let as0 = fNl.instArgStart[prodIi];
    fNl.argPool[as0 + 1] = nx; // change x * y -> x * x
  }
  if (verifyMirAfterOpt(modNl, snap3, null) != 0) return 6;
  if (snap3.unvalidatedCount != 1 || snap3.provedCount != 0) return 7;

  return 0;
}
