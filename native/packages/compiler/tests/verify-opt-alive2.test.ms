// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for Whole-CFG + BV + Memory + FP Alive2-style Translation Validation (`mir-verify-opt.ms`).
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../src/ir/mir";
import { f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import {
  CC_DEFAULT,
  EFF_ALL,
  FP_FAST,
  FP_STRICT,
  FPR_RNE,
  FPR_RTZ,
  LINK_EXPORT,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_CALL,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  packInstFlags,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_U32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VF_NOALIAS,
} from "../src/ir/mir-types";
import {
  getVerifyOptCert,
  setVerifyOptCert,
  snapshotMirBeforeOpt,
  verifyMirAfterOpt,
} from "../src/passes/mir-opt/mir-verify-opt";
import {
  CERT_EGRAPH,
  CERT_LRA,
  countVerifiedCerts,
  getProofCertsHead,
  resetProofCerts,
  verifyProofCert,
} from "../src/verify/cert";

function newTestFn(mod: MirModule, name: u8*, nameLen: i32, retTy: i32): MirFunc {
  let f = new MirFunc(mod.fnCount, name as usize, nameLen, TY_MIR_VOID, retTy, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(f);
  return f;
}

// Helper: snapshot `beforeMod`, run `verifyMirAfterOpt` against `afterMod` (same fn index 0).
function validatePair(beforeMod: MirModule, afterMod: MirModule): i32 {
  let snap = snapshotMirBeforeOpt(beforeMod);
  let err = new ByteBuffer(128);
  let mm = verifyMirAfterOpt(afterMod, snap, err);
  if (mm > 0) return -1;
  if (snap.provedCount == 1 && snap.mismatchCount == 0 && snap.unvalidatedCount == 0) return 1;
  return 0;
}

// (a) Multi-block CFG branch/phi optimization equivalence
export function test_cfg_branch_phi_equiv(): i32 {
  // 1. Swapped branch polarity: `if (x < y) x else y` vs `if (x >= y) y else x`
  let m1 = new MirModule();
  let f1 = newTestFn(m1, "min_a" as u8*, 5, TY_MIR_I32);
  let b1 = new MirBuilder(m1, f1);
  let x1 = b1.addFuncParam(TY_MIR_I32);
  let y1 = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let e1 = b1.addBlock(r1);
  let t1 = b1.addBlock(r1);
  let el1 = b1.addBlock(r1);
  let mg1 = b1.addBlock(r1);
  let phi1 = b1.addBlockParam(mg1, TY_MIR_I32);
  b1.positionAtBlock(e1);
  let cmp1 = b1.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, x1, y1);
  b1.setTermBr(e1, cmp1, t1, 0, 0, el1, 0, 0);
  b1.positionAtBlock(t1);
  let a0 = f1.pushArg(x1);
  b1.setTermJmp(t1, mg1, a0, 1);
  b1.positionAtBlock(el1);
  let a1 = f1.pushArg(y1);
  b1.setTermJmp(el1, mg1, a1, 1);
  b1.positionAtBlock(mg1);
  b1.setTermRet(mg1, phi1);

  let m2 = new MirModule();
  let f2 = newTestFn(m2, "min_a" as u8*, 5, TY_MIR_I32);
  let b2 = new MirBuilder(m2, f2);
  let x2 = b2.addFuncParam(TY_MIR_I32);
  let y2 = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let e2 = b2.addBlock(r2);
  let t2 = b2.addBlock(r2);
  let el2 = b2.addBlock(r2);
  let mg2 = b2.addBlock(r2);
  let phi2 = b2.addBlockParam(mg2, TY_MIR_I32);
  b2.positionAtBlock(e2);
  let cmp2 = b2.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, x2, y2);
  b2.setTermBr(e2, cmp2, t2, 0, 0, el2, 0, 0);
  b2.positionAtBlock(t2);
  let b0 = f2.pushArg(y2);
  b2.setTermJmp(t2, mg2, b0, 1);
  b2.positionAtBlock(el2);
  let b1a = f2.pushArg(x2);
  b2.setTermJmp(el2, mg2, b1a, 1);
  b2.positionAtBlock(mg2);
  b2.setTermRet(mg2, phi2);

  if (validatePair(m1, m2) != 1) return 1;

  // 2. If-conversion: `if (x < y) x else y` -> `select(y > x, x, y)`
  let m3 = new MirModule();
  let f3 = newTestFn(m3, "min_a" as u8*, 5, TY_MIR_I32);
  let b3 = new MirBuilder(m3, f3);
  let x3 = b3.addFuncParam(TY_MIR_I32);
  let y3 = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  let cmp3 = b3.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, 0, y3, x3);
  let sel3 = b3.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, cmp3, x3, y3);
  b3.setTermRet(bb3, sel3);

  if (validatePair(m1, m3) != 1) return 2;

  // 3. Constant branch folding: `if (true) x + 1 else x - 1` -> `ret x + 1`
  let m4 = new MirModule();
  let f4 = newTestFn(m4, "cfold" as u8*, 5, TY_MIR_I32);
  let b4 = new MirBuilder(m4, f4);
  let x4 = b4.addFuncParam(TY_MIR_I32);
  let r4 = b4.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let e4 = b4.addBlock(r4);
  let t4 = b4.addBlock(r4);
  let el4 = b4.addBlock(r4);
  b4.positionAtBlock(e4);
  let ct4 = b4.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, 0);
  b4.setTermBr(e4, ct4, t4, 0, 0, el4, 0, 0);
  b4.positionAtBlock(t4);
  let c1_4 = b4.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let add4 = b4.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, x4, c1_4);
  b4.setTermRet(t4, add4);
  b4.positionAtBlock(el4);
  let sub4 = b4.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, x4, c1_4);
  b4.setTermRet(el4, sub4);

  let m5 = new MirModule();
  let f5 = newTestFn(m5, "cfold" as u8*, 5, TY_MIR_I32);
  let b5 = new MirBuilder(m5, f5);
  let x5 = b5.addFuncParam(TY_MIR_I32);
  let r5 = b5.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb5 = b5.addBlock(r5);
  b5.positionAtBlock(bb5);
  let c1_5 = b5.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let add5 = b5.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, x5, c1_5);
  b5.setTermRet(bb5, add5);

  if (validatePair(m4, m5) != 1) return 3;

  // 4. Trivial diamond collapse: `if (x < y) x else x` -> `ret x`
  let m6 = new MirModule();
  let f6 = newTestFn(m6, "triv" as u8*, 4, TY_MIR_I32);
  let b6 = new MirBuilder(m6, f6);
  let x6 = b6.addFuncParam(TY_MIR_I32);
  let y6 = b6.addFuncParam(TY_MIR_I32);
  let r6 = b6.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let e6 = b6.addBlock(r6);
  let t6 = b6.addBlock(r6);
  let el6 = b6.addBlock(r6);
  b6.positionAtBlock(e6);
  let cmp6 = b6.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, x6, y6);
  b6.setTermBr(e6, cmp6, t6, 0, 0, el6, 0, 0);
  b6.positionAtBlock(t6);
  b6.setTermRet(t6, x6);
  b6.positionAtBlock(el6);
  b6.setTermRet(el6, x6);

  let m7 = new MirModule();
  let f7 = newTestFn(m7, "triv" as u8*, 4, TY_MIR_I32);
  let b7 = new MirBuilder(m7, f7);
  let x7 = b7.addFuncParam(TY_MIR_I32);
  b7.addFuncParam(TY_MIR_I32);
  let r7 = b7.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb7 = b7.addBlock(r7);
  b7.positionAtBlock(bb7);
  b7.setTermRet(bb7, x7);

  if (validatePair(m6, m7) != 1) return 4;
  return 0;
}

// (b) Bitvector strength-reduction & mask folding
export function test_bv_strength_and_masks(): i32 {
  // 1. `(x * 2) | (y ^ y) | (z & 0)` -> `x << 1`
  let m1 = new MirModule();
  let f1 = newTestFn(m1, "bv1" as u8*, 3, TY_MIR_I32);
  let b1 = new MirBuilder(m1, f1);
  let x1 = b1.addFuncParam(TY_MIR_I32);
  let y1 = b1.addFuncParam(TY_MIR_I32);
  let z1 = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let c0 = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let c2 = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let mul2 = b1.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, x1, c2);
  let xx = b1.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, y1, y1);
  let z0 = b1.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, z1, c0);
  let o1 = b1.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, mul2, xx);
  let o2 = b1.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, o1, z0);
  b1.setTermRet(bb1, o2);

  let m2 = new MirModule();
  let f2 = newTestFn(m2, "bv1" as u8*, 3, TY_MIR_I32);
  let b2 = new MirBuilder(m2, f2);
  let x2 = b2.addFuncParam(TY_MIR_I32);
  b2.addFuncParam(TY_MIR_I32);
  b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  b2.positionAtBlock(bb2);
  let c1_2 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let shl1 = b2.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, x2, c1_2);
  b2.setTermRet(bb2, shl1);

  if (validatePair(m1, m2) != 1) return 1;

  // 2. Mask folding: `((x & 0xff) & 0x0f)` -> `x & 0x0f`
  let m3 = new MirModule();
  let f3 = newTestFn(m3, "bv_mask" as u8*, 7, TY_MIR_I32);
  let b3 = new MirBuilder(m3, f3);
  let x3 = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  let mff = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0xff as i64, 0);
  let m0f = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0x0f as i64, 0);
  let a1 = b3.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, x3, mff);
  let a2 = b3.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, a1, m0f);
  b3.setTermRet(bb3, a2);

  let m4 = new MirModule();
  let f4 = newTestFn(m4, "bv_mask" as u8*, 7, TY_MIR_I32);
  let b4 = new MirBuilder(m4, f4);
  let x4 = b4.addFuncParam(TY_MIR_I32);
  let r4 = b4.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb4 = b4.addBlock(r4);
  b4.positionAtBlock(bb4);
  let m0f4 = b4.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0x0f as i64, 0);
  let af4 = b4.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, x4, m0f4);
  b4.setTermRet(bb4, af4);

  if (validatePair(m3, m4) != 1) return 2;

  // 3. Unsigned div/rem strength reduction: `udiv(x, 8) + urem(x, 16)` -> `(x >>> 3) + (x & 15)`
  let m5 = new MirModule();
  let f5 = newTestFn(m5, "bv_div" as u8*, 6, TY_MIR_U32);
  let b5 = new MirBuilder(m5, f5);
  let x5 = b5.addFuncParam(TY_MIR_U32);
  let r5 = b5.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb5 = b5.addBlock(r5);
  b5.positionAtBlock(bb5);
  let c8 = b5.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 8 as i64, 0);
  let c16 = b5.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, 0);
  let d = b5.appendInst2(MIR_OP_UDIV, TY_MIR_U32, 0, 0, 0 as i64, 0, x5, c8);
  let rem = b5.appendInst2(MIR_OP_UREM, TY_MIR_U32, 0, 0, 0 as i64, 0, x5, c16);
  let s5 = b5.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, 0, d, rem);
  b5.setTermRet(bb5, s5);

  let m6 = new MirModule();
  let f6 = newTestFn(m6, "bv_div" as u8*, 6, TY_MIR_U32);
  let b6 = new MirBuilder(m6, f6);
  let x6 = b6.addFuncParam(TY_MIR_U32);
  let r6 = b6.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb6 = b6.addBlock(r6);
  b6.positionAtBlock(bb6);
  let c3 = b6.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 3 as i64, 0);
  let c15 = b6.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 15 as i64, 0);
  let shr = b6.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, 0, x6, c3);
  let msk = b6.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, 0, x6, c15);
  let s6 = b6.appendInst2(MIR_OP_ADD, TY_MIR_U32, 0, 0, 0 as i64, 0, shr, msk);
  b6.setTermRet(bb6, s6);

  if (validatePair(m5, m6) != 1) return 3;

  // 4. Shifted mask annihilation: `(x << 4) & 0x0f` -> `0`
  let m7 = new MirModule();
  let f7 = newTestFn(m7, "bv_shlm" as u8*, 7, TY_MIR_I32);
  let b7 = new MirBuilder(m7, f7);
  let x7 = b7.addFuncParam(TY_MIR_I32);
  let r7 = b7.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb7 = b7.addBlock(r7);
  b7.positionAtBlock(bb7);
  let c4 = b7.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 4 as i64, 0);
  let c0f = b7.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0x0f as i64, 0);
  let sl = b7.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, x7, c4);
  let am = b7.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, sl, c0f);
  b7.setTermRet(bb7, am);

  let m8 = new MirModule();
  let f8 = newTestFn(m8, "bv_shlm" as u8*, 7, TY_MIR_I32);
  let b8 = new MirBuilder(m8, f8);
  b8.addFuncParam(TY_MIR_I32);
  let r8 = b8.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb8 = b8.addBlock(r8);
  b8.positionAtBlock(bb8);
  let cz = b8.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  b8.setTermRet(bb8, cz);

  if (validatePair(m7, m8) != 1) return 4;
  return 0;
}

// (c) Memory store-to-load forwarding & dead-store elimination & alias non-interference
export function test_mem_fwd_and_dse(): i32 {
  // 1. Dead stack store + store-to-load forwarding: `s=slot; *s=x; *s=y; ret *s` -> `ret y`
  let m1 = new MirModule();
  let f1 = newTestFn(m1, "mem_s2l" as u8*, 7, TY_MIR_I32);
  let b1 = new MirBuilder(m1, f1);
  let x1 = b1.addFuncParam(TY_MIR_I32);
  let y1 = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let slot1 = b1.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0);
  b1.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot1, x1);
  b1.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot1, y1);
  let ld1 = b1.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, slot1);
  b1.setTermRet(bb1, ld1);

  let m2 = new MirModule();
  let f2 = newTestFn(m2, "mem_s2l" as u8*, 7, TY_MIR_I32);
  let b2 = new MirBuilder(m2, f2);
  b2.addFuncParam(TY_MIR_I32);
  let y2 = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  b2.positionAtBlock(bb2);
  b2.setTermRet(bb2, y2);

  if (validatePair(m1, m2) != 1) return 1;

  // 2. Non-aliasing pointer forwarding + dead-store elimination:
  //    `store p(noalias), a; store q(noalias), b; r = load p; ret r`
  //    vs `store p(noalias), a; store q(noalias), b; ret a`
  let m3 = new MirModule();
  let f3 = newTestFn(m3, "mem_na" as u8*, 6, TY_MIR_I32);
  let b3 = new MirBuilder(m3, f3);
  let p3 = b3.addFuncParam(TY_MIR_PTR_U8);
  let q3 = b3.addFuncParam(TY_MIR_PTR_U8);
  let a3 = b3.addFuncParam(TY_MIR_I32);
  let bv3 = b3.addFuncParam(TY_MIR_I32);
  b3.setValMeta(p3, 1, 0, 0, 0, VF_NOALIAS);
  b3.setValMeta(q3, 2, 0, 0, 0, VF_NOALIAS);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  b3.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, p3, a3);
  b3.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, q3, bv3);
  let ldp3 = b3.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, p3);
  b3.setTermRet(bb3, ldp3);

  let m4 = new MirModule();
  let f4 = newTestFn(m4, "mem_na" as u8*, 6, TY_MIR_I32);
  let b4 = new MirBuilder(m4, f4);
  let p4 = b4.addFuncParam(TY_MIR_PTR_U8);
  let q4 = b4.addFuncParam(TY_MIR_PTR_U8);
  let a4 = b4.addFuncParam(TY_MIR_I32);
  let bv4 = b4.addFuncParam(TY_MIR_I32);
  b4.setValMeta(p4, 1, 0, 0, 0, VF_NOALIAS);
  b4.setValMeta(q4, 2, 0, 0, 0, VF_NOALIAS);
  let r4 = b4.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb4 = b4.addBlock(r4);
  b4.positionAtBlock(bb4);
  b4.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, p4, a4);
  b4.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, q4, bv4);
  b4.setTermRet(bb4, a4);

  if (validatePair(m3, m4) != 1) return 2;

  // 3. Dead observable store elimination: `store p, x; store p, y; ret 0` -> `store p, y; ret 0`
  let m5 = new MirModule();
  let f5 = newTestFn(m5, "mem_dse" as u8*, 7, TY_MIR_I32);
  let b5 = new MirBuilder(m5, f5);
  let p5 = b5.addFuncParam(TY_MIR_PTR_U8);
  let x5 = b5.addFuncParam(TY_MIR_I32);
  let y5 = b5.addFuncParam(TY_MIR_I32);
  let r5 = b5.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb5 = b5.addBlock(r5);
  b5.positionAtBlock(bb5);
  b5.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, p5, x5);
  b5.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, p5, y5);
  let z5 = b5.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  b5.setTermRet(bb5, z5);

  let m6 = new MirModule();
  let f6 = newTestFn(m6, "mem_dse" as u8*, 7, TY_MIR_I32);
  let b6 = new MirBuilder(m6, f6);
  let p6 = b6.addFuncParam(TY_MIR_PTR_U8);
  b6.addFuncParam(TY_MIR_I32);
  let y6 = b6.addFuncParam(TY_MIR_I32);
  let r6 = b6.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb6 = b6.addBlock(r6);
  b6.positionAtBlock(bb6);
  b6.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, p6, y6);
  let z6 = b6.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  b6.setTermRet(bb6, z6);

  if (validatePair(m5, m6) != 1) return 3;

  // 4. Field-address non-interference: `store f0, x; store f1, y; ret load f0` -> `store f0, x; store f1, y; ret x`
  let m7 = new MirModule();
  let f7 = newTestFn(m7, "mem_fld" as u8*, 7, TY_MIR_I32);
  let b7 = new MirBuilder(m7, f7);
  let p7 = b7.addFuncParam(TY_MIR_PTR_U8);
  let x7 = b7.addFuncParam(TY_MIR_I32);
  let y7 = b7.addFuncParam(TY_MIR_I32);
  let r7 = b7.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb7 = b7.addBlock(r7);
  b7.positionAtBlock(bb7);
  let fa0 = b7.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, p7);
  let fa1 = b7.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 1, 0 as i64, 0, p7);
  b7.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, fa0, x7);
  b7.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, fa1, y7);
  let lv7 = b7.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, fa0);
  b7.setTermRet(bb7, lv7);

  let m8 = new MirModule();
  let f8 = newTestFn(m8, "mem_fld" as u8*, 7, TY_MIR_I32);
  let b8 = new MirBuilder(m8, f8);
  let p8 = b8.addFuncParam(TY_MIR_PTR_U8);
  let x8 = b8.addFuncParam(TY_MIR_I32);
  let y8 = b8.addFuncParam(TY_MIR_I32);
  let r8 = b8.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb8 = b8.addBlock(r8);
  b8.positionAtBlock(bb8);
  let fb0 = b8.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, p8);
  let fb1 = b8.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 1, 0 as i64, 0, p8);
  b8.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, fb0, x8);
  b8.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, fb1, y8);
  b8.setTermRet(bb8, x8);

  if (validatePair(m7, m8) != 1) return 4;
  return 0;
}

// (d) IEEE-754 FP preservation + rejecting invalid non-associative FP reassociation
export function test_fp_ieee_and_reassoc(): i32 {
  let strictFlags = packInstFlags(0, FP_STRICT, FPR_RNE, 0, 0, 0, 0);
  let rtzFlags = packInstFlags(0, FP_STRICT, FPR_RTZ, 0, 0, 0, 0);
  let fastFlags = packInstFlags(0, FP_FAST, FPR_RNE, 0, 0, 0, 0);

  // 1. Exact IEEE-754: `x * 2.0` === `x + x` (RNE) -> PROVED
  let m1 = new MirModule();
  let f1 = newTestFn(m1, "fp_dbl" as u8*, 6, TY_MIR_F64);
  let b1 = new MirBuilder(m1, f1);
  let x1 = b1.addFuncParam(TY_MIR_F64);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let c2 = b1.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, strictFlags, 0, f64ToBits(2.0), 0);
  let fm = b1.appendInst2(MIR_OP_FMUL, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, x1, c2);
  b1.setTermRet(bb1, fm);

  let m2 = new MirModule();
  let f2 = newTestFn(m2, "fp_dbl" as u8*, 6, TY_MIR_F64);
  let b2 = new MirBuilder(m2, f2);
  let x2 = b2.addFuncParam(TY_MIR_F64);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  b2.positionAtBlock(bb2);
  let fa = b2.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, x2, x2);
  b2.setTermRet(bb2, fa);

  if (validatePair(m1, m2) != 1) return 1;

  // 2. Reject invalid signed-zero fold: `x + (+0.0)` -> `x` in FP_STRICT -> MISMATCH
  let m3 = new MirModule();
  let f3 = newTestFn(m3, "fp_sz" as u8*, 5, TY_MIR_F64);
  let b3 = new MirBuilder(m3, f3);
  let x3 = b3.addFuncParam(TY_MIR_F64);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  let zp = b3.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, strictFlags, 0, f64ToBits(0.0), 0);
  let adz = b3.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, x3, zp);
  b3.setTermRet(bb3, adz);

  let m4 = new MirModule();
  let f4 = newTestFn(m4, "fp_sz" as u8*, 5, TY_MIR_F64);
  let b4 = new MirBuilder(m4, f4);
  let x4 = b4.addFuncParam(TY_MIR_F64);
  let r4 = b4.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb4 = b4.addBlock(r4);
  b4.positionAtBlock(bb4);
  b4.setTermRet(bb4, x4);

  if (validatePair(m3, m4) != -1) return 2;

  // 3. Allow `x + 0.0` -> `x` under FP_FAST -> PROVED
  let m5 = new MirModule();
  let f5 = newTestFn(m5, "fp_fast" as u8*, 7, TY_MIR_F64);
  let b5 = new MirBuilder(m5, f5);
  let x5 = b5.addFuncParam(TY_MIR_F64);
  let r5 = b5.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb5 = b5.addBlock(r5);
  b5.positionAtBlock(bb5);
  let zpf = b5.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, fastFlags, 0, f64ToBits(0.0), 0);
  let adzf = b5.appendInst2(MIR_OP_FADD, TY_MIR_F64, fastFlags, 0, 0 as i64, 0, x5, zpf);
  b5.setTermRet(bb5, adzf);

  let m6 = new MirModule();
  let f6 = newTestFn(m6, "fp_fast" as u8*, 7, TY_MIR_F64);
  let b6 = new MirBuilder(m6, f6);
  let x6 = b6.addFuncParam(TY_MIR_F64);
  let r6 = b6.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb6 = b6.addBlock(r6);
  b6.positionAtBlock(bb6);
  b6.setTermRet(bb6, x6);

  if (validatePair(m5, m6) != 1) return 3;

  // 4. Reject non-associative FP reassociation: `(a + b) + c` vs `a + (b + c)` in FP_STRICT -> MISMATCH
  let m7 = new MirModule();
  let f7 = newTestFn(m7, "fp_assoc" as u8*, 8, TY_MIR_F64);
  let b7 = new MirBuilder(m7, f7);
  let a7 = b7.addFuncParam(TY_MIR_F64);
  let bv7 = b7.addFuncParam(TY_MIR_F64);
  let c7 = b7.addFuncParam(TY_MIR_F64);
  let r7 = b7.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb7 = b7.addBlock(r7);
  b7.positionAtBlock(bb7);
  let ab7 = b7.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, a7, bv7);
  let abc7 = b7.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, ab7, c7);
  b7.setTermRet(bb7, abc7);

  let m8 = new MirModule();
  let f8 = newTestFn(m8, "fp_assoc" as u8*, 8, TY_MIR_F64);
  let b8 = new MirBuilder(m8, f8);
  let a8 = b8.addFuncParam(TY_MIR_F64);
  let bv8 = b8.addFuncParam(TY_MIR_F64);
  let c8 = b8.addFuncParam(TY_MIR_F64);
  let r8 = b8.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb8 = b8.addBlock(r8);
  b8.positionAtBlock(bb8);
  let bc8 = b8.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, bv8, c8);
  let abc8 = b8.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, a8, bc8);
  b8.setTermRet(bb8, abc8);

  if (validatePair(m7, m8) != -1) return 4;

  // 5. Reject rounding mode mutation (RNE -> RTZ) -> MISMATCH
  let m9 = new MirModule();
  let f9 = newTestFn(m9, "fp_rnd" as u8*, 6, TY_MIR_F64);
  let b9 = new MirBuilder(m9, f9);
  let x9 = b9.addFuncParam(TY_MIR_F64);
  let y9 = b9.addFuncParam(TY_MIR_F64);
  let r9 = b9.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb9 = b9.addBlock(r9);
  b9.positionAtBlock(bb9);
  let s9 = b9.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, x9, y9);
  b9.setTermRet(bb9, s9);

  let m10 = new MirModule();
  let f10 = newTestFn(m10, "fp_rnd" as u8*, 6, TY_MIR_F64);
  let b10 = new MirBuilder(m10, f10);
  let x10 = b10.addFuncParam(TY_MIR_F64);
  let y10 = b10.addFuncParam(TY_MIR_F64);
  let r10 = b10.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb10 = b10.addBlock(r10);
  b10.positionAtBlock(bb10);
  let s10 = b10.appendInst2(MIR_OP_FADD, TY_MIR_F64, rtzFlags, 0, 0 as i64, 0, x10, y10);
  b10.setTermRet(bb10, s10);

  if (validatePair(m9, m10) != -1) return 5;

  // 6. Reject unauthorized FMA fusion in FP_STRICT -> MISMATCH
  let m11 = new MirModule();
  let f11 = newTestFn(m11, "fp_fma" as u8*, 6, TY_MIR_F64);
  let b11 = new MirBuilder(m11, f11);
  let a11 = b11.addFuncParam(TY_MIR_F64);
  let bv11 = b11.addFuncParam(TY_MIR_F64);
  let c11 = b11.addFuncParam(TY_MIR_F64);
  let r11 = b11.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb11 = b11.addBlock(r11);
  b11.positionAtBlock(bb11);
  let p11 = b11.appendInst2(MIR_OP_FMUL, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, a11, bv11);
  let s11 = b11.appendInst2(MIR_OP_FADD, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, p11, c11);
  b11.setTermRet(bb11, s11);

  let m12 = new MirModule();
  let f12 = newTestFn(m12, "fp_fma" as u8*, 6, TY_MIR_F64);
  let b12 = new MirBuilder(m12, f12);
  let a12 = b12.addFuncParam(TY_MIR_F64);
  let bv12 = b12.addFuncParam(TY_MIR_F64);
  let c12 = b12.addFuncParam(TY_MIR_F64);
  let r12 = b12.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb12 = b12.addBlock(r12);
  b12.positionAtBlock(bb12);
  let fma12 = b12.appendInst3(MIR_OP_FMA, TY_MIR_F64, strictFlags, 0, 0 as i64, 0, a12, bv12, c12);
  b12.setTermRet(bb12, fma12);

  if (validatePair(m11, m12) != -1) return 6;
  return 0;
}

// (e) Deliberately corrupted MIR mutations caught as MIR_VAL_MISMATCH + soundness on calls
export function test_corrupted_mir_mismatch(): i32 {
  // 1. BV mask corruption: `x & 0xff` -> `x & 0xfe` -> MISMATCH
  let m1 = new MirModule();
  let f1 = newTestFn(m1, "bad_bv" as u8*, 6, TY_MIR_I32);
  let b1 = new MirBuilder(m1, f1);
  let x1 = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let mff = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0xff as i64, 0);
  let a1 = b1.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, x1, mff);
  b1.setTermRet(bb1, a1);

  let m2 = new MirModule();
  let f2 = newTestFn(m2, "bad_bv" as u8*, 6, TY_MIR_I32);
  let b2 = new MirBuilder(m2, f2);
  let x2 = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  b2.positionAtBlock(bb2);
  let mfe = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0xfe as i64, 0);
  let a2 = b2.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, x2, mfe);
  b2.setTermRet(bb2, a2);

  if (validatePair(m1, m2) != -1) return 1;

  // 2. Deleted live observable store: `store p, x; ret 0` -> `ret 0` -> MISMATCH
  let m3 = new MirModule();
  let f3 = newTestFn(m3, "bad_mem" as u8*, 7, TY_MIR_I32);
  let b3 = new MirBuilder(m3, f3);
  let p3 = b3.addFuncParam(TY_MIR_PTR_U8);
  let x3 = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  b3.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, p3, x3);
  let z3 = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  b3.setTermRet(bb3, z3);

  let m4 = new MirModule();
  let f4 = newTestFn(m4, "bad_mem" as u8*, 7, TY_MIR_I32);
  let b4 = new MirBuilder(m4, f4);
  b4.addFuncParam(TY_MIR_PTR_U8);
  b4.addFuncParam(TY_MIR_I32);
  let r4 = b4.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb4 = b4.addBlock(r4);
  b4.positionAtBlock(bb4);
  let z4 = b4.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  b4.setTermRet(bb4, z4);

  if (validatePair(m3, m4) != -1) return 2;

  // 3. Corrupted CFG phi arm: `if (x < y) x else y` -> `if (x < y) x else x` -> MISMATCH
  let m5 = new MirModule();
  let f5 = newTestFn(m5, "bad_cfg" as u8*, 7, TY_MIR_I32);
  let b5 = new MirBuilder(m5, f5);
  let x5 = b5.addFuncParam(TY_MIR_I32);
  let y5 = b5.addFuncParam(TY_MIR_I32);
  let r5 = b5.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let e5 = b5.addBlock(r5);
  let t5 = b5.addBlock(r5);
  let el5 = b5.addBlock(r5);
  let mg5 = b5.addBlock(r5);
  let phi5 = b5.addBlockParam(mg5, TY_MIR_I32);
  b5.positionAtBlock(e5);
  let cmp5 = b5.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, x5, y5);
  b5.setTermBr(e5, cmp5, t5, 0, 0, el5, 0, 0);
  b5.positionAtBlock(t5);
  b5.setTermJmp(t5, mg5, f5.pushArg(x5), 1);
  b5.positionAtBlock(el5);
  b5.setTermJmp(el5, mg5, f5.pushArg(y5), 1);
  b5.positionAtBlock(mg5);
  b5.setTermRet(mg5, phi5);

  let m6 = new MirModule();
  let f6 = newTestFn(m6, "bad_cfg" as u8*, 7, TY_MIR_I32);
  let b6 = new MirBuilder(m6, f6);
  let x6 = b6.addFuncParam(TY_MIR_I32);
  let y6 = b6.addFuncParam(TY_MIR_I32);
  let r6 = b6.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let e6 = b6.addBlock(r6);
  let t6 = b6.addBlock(r6);
  let el6 = b6.addBlock(r6);
  let mg6 = b6.addBlock(r6);
  let phi6 = b6.addBlockParam(mg6, TY_MIR_I32);
  b6.positionAtBlock(e6);
  let cmp6 = b6.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, x6, y6);
  b6.setTermBr(e6, cmp6, t6, 0, 0, el6, 0, 0);
  b6.positionAtBlock(t6);
  b6.setTermJmp(t6, mg6, f6.pushArg(x6), 1);
  b6.positionAtBlock(el6);
  b6.setTermJmp(el6, mg6, f6.pushArg(x6), 1); // corrupted!
  b6.positionAtBlock(mg6);
  b6.setTermRet(mg6, phi6);

  if (validatePair(m5, m6) != -1) return 3;

  // 4. Function with CALL -> conservatively UNVALIDATED (never falsely proved!)
  let m7 = new MirModule();
  let f7 = newTestFn(m7, "eff_fn" as u8*, 6, TY_MIR_I32);
  let b7 = new MirBuilder(m7, f7);
  let x7 = b7.addFuncParam(TY_MIR_I32);
  let r7 = b7.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb7 = b7.addBlock(r7);
  b7.positionAtBlock(bb7);
  let cv7 = b7.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, 0, 0 as i64, 0, x7);
  b7.setTermRet(bb7, cv7);

  let m8 = new MirModule();
  let f8 = newTestFn(m8, "eff_fn" as u8*, 6, TY_MIR_I32);
  let b8 = new MirBuilder(m8, f8);
  let x8 = b8.addFuncParam(TY_MIR_I32);
  let r8 = b8.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb8 = b8.addBlock(r8);
  b8.positionAtBlock(bb8);
  b8.setTermRet(bb8, x8);

  if (validatePair(m7, m8) != 0) return 4;
  return 0;
}

// (f) Certificate emission mode (`setVerifyOptCert(true)`) emits valid CERT_EGRAPH / CERT_LRA
export function test_cert_emission(): i32 {
  resetProofCerts();
  if (getVerifyOptCert()) return 1;
  setVerifyOptCert(true);
  if (!getVerifyOptCert()) return 2;

  // Emit a BV proof cert (`x * 2` -> `x << 1`)
  let m1 = new MirModule();
  let f1 = newTestFn(m1, "cert_bv" as u8*, 7, TY_MIR_I32);
  let b1 = new MirBuilder(m1, f1);
  let x1 = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let c2 = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let mul = b1.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, x1, c2);
  b1.setTermRet(bb1, mul);

  let m2 = new MirModule();
  let f2 = newTestFn(m2, "cert_bv" as u8*, 7, TY_MIR_I32);
  let b2 = new MirBuilder(m2, f2);
  let x2 = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  b2.positionAtBlock(bb2);
  let c1 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let shl = b2.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, x2, c1);
  b2.setTermRet(bb2, shl);

  if (validatePair(m1, m2) != 1) { setVerifyOptCert(false); return 3; }

  // Emit an XOR-self proof cert (`x ^ x` -> `0`)
  let m3 = new MirModule();
  let f3 = newTestFn(m3, "cert_xor" as u8*, 8, TY_MIR_I32);
  let b3 = new MirBuilder(m3, f3);
  let x3 = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  b3.positionAtBlock(bb3);
  let xr = b3.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, x3, x3);
  b3.setTermRet(bb3, xr);

  let m4 = new MirModule();
  let f4 = newTestFn(m4, "cert_xor" as u8*, 8, TY_MIR_I32);
  let b4 = new MirBuilder(m4, f4);
  b4.addFuncParam(TY_MIR_I32);
  let r4 = b4.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb4 = b4.addBlock(r4);
  b4.positionAtBlock(bb4);
  let z4 = b4.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  b4.setTermRet(bb4, z4);

  if (validatePair(m3, m4) != 1) { setVerifyOptCert(false); return 4; }

  setVerifyOptCert(false);
  let verifiedCnt = countVerifiedCerts();
  if (verifiedCnt < 2) return 5;

  let cur = getProofCertsHead();
  while (cur != null) {
    if (cur.kind != CERT_EGRAPH && cur.kind != CERT_LRA) return 6;
    if (!verifyProofCert(cur)) return 7;
    cur = cur.next;
  }
  return 0;
}
