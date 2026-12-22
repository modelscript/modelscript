// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 2 MIR Core Unit Tests:
// - All 6+1 region kinds & all MirTypeKinds
// - CFG analysis (RPO, dominators, natural loops) on diamond, loop, and switch CFGs
// - All 7 verifyMir invariants (positive + negative violation tests)
// - Lossless printMir -> parseMir -> verifyMir -> mirStructuralEqual round-trip
//   including NaN, -0.0, Inf, and binary strings (\x00..\xff)
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../src/ir/mir";
import { bitsToF64, computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../src/ir/mir-cfg";
import { mirStructuralEqual, parseMir } from "../src/ir/mir-parse";
import { printMir } from "../src/ir/mir-print";
import {
  AS_GLOBAL,
  AS_STORAGE_RO,
  AS_STORAGE_RW,
  CC_DEFAULT,
  CERT_INTERVAL,
  DIST_UNIFORM,
  EFF_ALL,
  EFF_MEM_READ,
  EFF_NONE,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_BARRIER,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_ICMP,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LOAD,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SDIV,
  MIR_OP_SELECT_CT,
  MIR_OP_SUBGROUP_OP,
  REG_DIALECT,
  REG_OPT,
  REG_PAR_FOR,
  REG_REL,
  REG_SEQ,
  REG_SYMBOLIC,
  REG_SYNC,
  REPR_DEFAULT,
  SEC_SECRET,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_RNG_KEY,
  TY_MIR_VOID,
  UNIF_DIVERGENT,
  UNIF_SUBGROUP,
  UNIF_WORKGROUP,
  VF_LINEAR,
  VF_NOALIAS,
  VF_NOTRAP,
} from "../src/ir/mir-types";
import { verifyMir } from "../src/ir/mir-verify";

export function test_mir_types_regions_and_roundtrip(): i32 {
  let mod = new MirModule();
  let tBv = mod.internBvType(12);
  let tL4 = mod.internLogic4Type(8);
  let tVec = mod.internVecType(TY_MIR_F64, 4);
  let tNd = mod.internNdViewType(TY_MIR_F64, 2, AS_STORAGE_RO);
  let tSl = mod.internSliceType(TY_MIR_I32, AS_STORAGE_RW);
  let tLin = mod.internLinearType(TY_MIR_I32);
  let tDial = mod.internDialectType(7, 42);
  let re0 = mod.pushTypeExtra(TY_MIR_I32);
  let tRel = mod.internRelType(re0, 1);
  let ue0 = mod.pushTypeExtra(TY_MIR_I32);
  mod.pushTypeExtra(TY_MIR_F64);
  let tUni = mod.internTaggedUnionType(ue0, 2);

  if (tBv < 20 || tL4 < 20 || tVec < 20 || tNd < 20 || tSl < 20 || tLin < 20 || tDial < 20 || tRel < 20 || tUni < 20) return 1;
  if (mod.internBvType(12) != tBv) return 2;
  if (TY_MIR_RNG_KEY != 18) return 3;

  let sid = mod.addStruct("Pair" as usize, 4, 8, 4, REPR_DEFAULT, 1);
  mod.addStructField(sid, "x" as usize, 1, TY_MIR_I32, 0, 4);
  mod.addStructField(sid, "y" as usize, 1, TY_MIR_I32, 4, 4);
  mod.internStructType(sid);

  mod.addGlobal("g0" as usize, 2, TY_MIR_I32, 1, 7 as i64, AS_GLOBAL, LINK_INTERNAL, 0);
  // Binary string with NUL, quote, backslash, newline, 0xff
  let binStr = "\x00\"\\\n\xff";
  mod.addString(binStr.data as usize, binStr.len as i32);
  let loc1 = mod.addLoc(3, 12, 5, -1);
  let cert1 = mod.addCert(CERT_INTERVAL, 1, loc1);

  let fn = new MirFunc(0, "rt_fn" as usize, 5, TY_MIR_VOID, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let rSeq = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let rPar = bld.addRegion(REG_PAR_FOR, rSeq, EFF_ALL, UNIF_WORKGROUP, 0);
  let rSync = bld.addRegion(REG_SYNC, rSeq, EFF_ALL, UNIF_WORKGROUP, 0);
  let rRel = bld.addRegion(REG_REL, rSeq, EFF_ALL, UNIF_WORKGROUP, 0);
  let rSym = bld.addRegion(REG_SYMBOLIC, rSeq, EFF_ALL, UNIF_WORKGROUP, 0);
  let rOpt = bld.addRegion(REG_OPT, rSeq, EFF_ALL, UNIF_WORKGROUP, 0);
  let rDial = bld.addRegion(REG_DIALECT, rSeq, EFF_ALL, UNIF_WORKGROUP, 9);
  if (rPar <= rSeq || rSync <= rPar || rRel <= rSync || rSym <= rRel || rOpt <= rSym || rDial <= rOpt) return 4;

  let bb0 = bld.addBlock(rSeq);
  // Edge floats: -0.0, +Inf, canonical NaN bit pattern
  let negZeroBits: i64 = (0x8000000000000000 as u64) as i64;
  let infBits: i64 = (0x7ff0000000000000 as u64) as i64;
  let nanBits: i64 = (0x7ff8000000000001 as u64) as i64;
  let v0 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, negZeroBits, loc1);
  let v1 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, infBits, loc1);
  let v2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, nanBits, loc1);
  bld.setValMeta(v0, 2, AS_STORAGE_RO, UNIF_WORKGROUP, 0, VF_NOALIAS | VF_NOTRAP);
  bld.setValCert(v0, cert1);
  fn.ensureUncertMeta();
  unsafe {
    fn.umDistKind[v0] = DIST_UNIFORM as u8;
    fn.umLoBits[v0] = f64ToBits(1.0);
    fn.umHiBits[v0] = f64ToBits(2.5);
  }
  if (bitsToF64(f64ToBits(3.25)) != 3.25) return 5;
  if (v1 < 0 || v2 < 0) return 6;
  bld.setTermRet(bb0, v0);

  let sha = computeFuncCanonicalHash(mod, fn);
  if (sha.len != 64) return 7;

  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 8;

  let txt = printMir(mod);
  let parsed = parseMir(txt.data as usize, txt.len as i32, err);
  if (parsed == null) return 9;
  let pm = parsed;
  if (verifyMir(pm, err) != 0) return 10;
  if (!mirStructuralEqual(mod, pm, err)) return 11;

  // Verify exact bit preservation on floats after round-trip.
  let pfn = pm.getFunc(0);
  unsafe {
    if (pfn.instImm64[0] != negZeroBits) return 12;
    if (pfn.instImm64[1] != infBits) return 13;
    if (pfn.instImm64[2] != nanBits) return 14;
  }
  return 0;
}

export function test_mir_cfg_dom_and_loops(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "cfg_fn" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let bb1 = bld.addBlock(r); // loop header
  let bb2 = bld.addBlock(r); // loop body
  let bb3 = bld.addBlock(r); // exit switch
  let bb4 = bld.addBlock(r);
  let bb5 = bld.addBlock(r);
  let bb6 = bld.addBlock(r);

  bld.positionAtBlock(bb0);
  bld.setTermJmp(bb0, bb1, 0, 0);

  bld.positionAtBlock(bb1);
  let cond = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, 0);
  bld.setTermBr(bb1, cond, bb2, 0, 0, bb3, 0, 0);

  bld.positionAtBlock(bb2);
  bld.setTermJmp(bb2, bb1, 0, 0);

  bld.positionAtBlock(bb3);
  let swStart = fn.pushSwitchCase(1 as i64, bb4);
  fn.pushSwitchCase(2 as i64, bb5);
  bld.setTermSwitch(bb3, c0, bb6, swStart, 2);

  bld.positionAtBlock(bb4);
  bld.setTermRet(bb4, c0);
  bld.positionAtBlock(bb5);
  bld.setTermRet(bb5, c0);
  bld.positionAtBlock(bb6);
  bld.setTermRet(bb6, c0);

  mirAnalyzeFunc(fn);
  if (fn.rpoCount != 7) return 1;
  if (!mirDominates(fn, bb0, bb1)) return 2;
  if (!mirDominates(fn, bb1, bb2)) return 3;
  if (!mirDominates(fn, bb1, bb3)) return 4;
  if (mirDominates(fn, bb4, bb5)) return 5;
  unsafe {
    if (fn.blkLoopDepth[bb1] != 1) return 6;
    if (fn.blkLoopDepth[bb2] != 1) return 7;
    if (fn.blkLoopDepth[bb3] != 0) return 8;
    if (fn.blkLoopHeader[bb2] != bb1) return 9;
  }
  if (verifyMir(mod, null) != 0) return 10;
  return 0;
}

export function test_mir_verify_all_7_invariants(): i32 {
  let err = new ByteBuffer(256);

  // Invariant 1: SSA dominance violation (use before def in same block)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv1" as usize, 4, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let bad = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, 1, 1);
    let _later = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
    bld.setTermRet(bb0, bad);
    if (_later < 0) return 1;
    if (verifyMir(mod, err) == 0) return 1;
  }

  // Invariant 2: Region discipline violation (jump into non-entry block of child region)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv2" as usize, 4, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let r0 = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let r1 = bld.addRegion(REG_SEQ, r0, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r0);
    let bb1 = bld.addBlock(r1);
    let bb2 = bld.addBlock(r1);
    bld.setTermJmp(bb0, bb2, 0, 0);
    bld.setTermRet(bb1, -1);
    bld.setTermRet(bb2, -1);
    if (verifyMir(mod, err) == 0) return 2;
  }

  // Invariant 3: Linear resource balance (positive + leak + double-consume)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv3_ok" as usize, 7, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let tLin = mod.internLinearType(TY_MIR_I32);
    let tok = bld.appendInst0(MIR_OP_LINEAR_MAKE, tLin, 0, 0, 0 as i64, 0);
    bld.setValMeta(tok, 0, 0, 0, 0, VF_LINEAR);
    bld.appendInst1(MIR_OP_LINEAR_CONSUME, TY_MIR_VOID, 0, 0, 0 as i64, 0, tok);
    bld.setTermRet(bb0, -1);
    if (verifyMir(mod, err) != 0) return 3;

    // Double consume must fail
    bld.positionAtBlock(bb0);
    bld.appendInst1(MIR_OP_LINEAR_CONSUME, TY_MIR_VOID, 0, 0, 0 as i64, 0, tok);
    if (verifyMir(mod, err) == 0) return 4;
  }
  {
    // Leak without consume must fail
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv3_leak" as usize, 9, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let tLin = mod.internLinearType(TY_MIR_I32);
    let tok = bld.appendInst0(MIR_OP_LINEAR_MAKE, tLin, 0, 0, 0 as i64, 0);
    bld.setValMeta(tok, 0, 0, 0, 0, VF_LINEAR);
    bld.setTermRet(bb0, -1);
    if (verifyMir(mod, err) == 0) return 5;
  }

  // Invariant 4: Effect containment violation (LOAD in EFF_NONE region)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv4" as usize, 4, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let p = bld.addFuncParam(TY_MIR_PTR_U8);
    let r = bld.addRegion(REG_SEQ, -1, EFF_NONE, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let lv = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, p);
    bld.setTermRet(bb0, lv);
    if (verifyMir(mod, err) == 0) return 6;
    // Allow when region & fn include EFF_MEM_READ
    fn.effectMask = EFF_MEM_READ;
    unsafe { fn.regEffectMask[r] = EFF_MEM_READ; }
    if (verifyMir(mod, err) != 0) return 7;
  }

  // Invariant 5: GPU Uniformity (barrier in divergent region fails; subgroup in sg passes)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv5" as usize, 4, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let rDiv = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_DIVERGENT, 0);
    let bb0 = bld.addBlock(rDiv);
    bld.appendInst0(MIR_OP_BARRIER, TY_MIR_VOID, 0, 0, 0 as i64, 0);
    bld.setTermRet(bb0, -1);
    if (verifyMir(mod, err) == 0) return 8;

    unsafe { fn.regUniformity[rDiv] = UNIF_WORKGROUP; }
    if (verifyMir(mod, err) != 0) return 9;

    let mod2 = new MirModule();
    let fn2 = new MirFunc(0, "inv5_sg" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod2.addFunc(fn2);
    let bld2 = new MirBuilder(mod2, fn2);
    let rSg = bld2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_SUBGROUP, 0);
    let bbSg = bld2.addBlock(rSg);
    let c = bld2.appendInst0(MIR_OP_SUBGROUP_OP, TY_MIR_I32, 0, 0, 0 as i64, 0);
    bld2.setTermRet(bbSg, c);
    if (verifyMir(mod2, err) != 0) return 10;
  }

  // Invariant 6: Constant-Time Security (Secret in branch or sdiv fails; select.ct passes)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv6_ok" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let sec = bld.addFuncParam(TY_MIR_BOOL);
    let a = bld.addFuncParam(TY_MIR_I32);
    let b = bld.addFuncParam(TY_MIR_I32);
    bld.setValMeta(sec, 0, 0, 0, SEC_SECRET, 0);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let sel = bld.appendInst3(MIR_OP_SELECT_CT, TY_MIR_I32, 0, 0, 0 as i64, 0, sec, a, b);
    bld.setTermRet(bb0, sel);
    if (verifyMir(mod, err) != 0) return 11;

    // Secret in sdiv must fail
    let badDiv = bld.appendInst2(MIR_OP_SDIV, TY_MIR_I32, 0, 0, 0 as i64, 0, sel, b);
    bld.setTermRet(bb0, badDiv);
    if (verifyMir(mod, err) == 0) return 12;
  }
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "inv6_br" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let sec = bld.addFuncParam(TY_MIR_I32);
    bld.setValMeta(sec, 0, 0, 0, SEC_SECRET, 0);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    let z = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let cmp = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, sec, z);
    let bb1 = bld.addBlock(r);
    bld.setTermRet(bb1, z);
    bld.setTermBr(bb0, cmp, bb1, 0, 0, bb1, 0, 0);
    if (verifyMir(mod, err) == 0) return 13;
  }

  // Invariant 7: Proof integrity (valid cert passes, invalidated cert fails)
  {
    let mod = new MirModule();
    let c1 = mod.addCert(CERT_INTERVAL, 1, 0);
    let fn = new MirFunc(0, "inv7" as usize, 4, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
    mod.addFunc(fn);
    let bld = new MirBuilder(mod, fn);
    let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
    let bb0 = bld.addBlock(r);
    bld.appendInst0(MIR_OP_PROVED_GUARD, TY_MIR_VOID, 0, c1, 0 as i64, 0);
    bld.setTermRet(bb0, -1);
    if (verifyMir(mod, err) != 0) return 14;
    mod.invalidateCert(c1);
    if (verifyMir(mod, err) == 0) return 15;
  }

  return 0;
}
