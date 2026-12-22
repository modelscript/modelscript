// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-Memory Equality Saturation E-Graph Unit & Parity Tests:
// - std/graph/rewrite union-find, hashcons deduplication, congruence closure, extraction
// - Phase-ordering wins: ((x * 8) / 1) + (y - y) + (z ^ z) -> x << 3
// - Bitwise identities, x * 2 -> x + x, associative constant grouping
// - IEEE-754 strict FP safety, --fast-math FMA fusion & target cost awareness
// - Signed sdiv/srem safety, OVF_TRAP & SEC_SECRET preservation
// - Rewrite trace emission API (Wave 4D CERT_EGRAPH foundation)
// - End-to-end semantic parity functions (exercised on WASM-MIR, C23-MIR, x64)
import {
  EG_ADD,
  EG_CONST,
  EG_MUL,
  EG_SUB,
  EG_VAR,
  egraphAdd,
  egraphClassCount,
  egraphCost,
  egraphExtractStr,
  egraphFind,
  egraphNew,
  egraphNodeCount,
  egraphRebuild,
  egraphSaturate,
  egraphUnion,
} from "@modelscript/std/graph/rewrite";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../src/ir/mir";
import { f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import {
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  OVF_TRAP,
  REG_SEQ,
  SEC_SECRET,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_U32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { verifyMir } from "../src/ir/mir-verify";
import { mirRunFuncDce } from "../src/passes/mir-opt/mir-dce";
import {
  clearEgraphTrace,
  EGRAPH_COST_C23,
  EGRAPH_COST_WASM,
  EGRAPH_COST_WGSL,
  EGRAPH_COST_X64,
  getEgraphRewriteCount,
  getEgraphTraceAfterHash,
  getEgraphTraceBeforeHash,
  getEgraphTraceCount,
  getEgraphTraceRuleId,
  mirRunEgraph,
  setEgraphCostTarget,
  setEgraphTrace,
} from "../src/passes/mir-opt/mir-egraph";
import { isEgraphOpt, optimizeMir, setEgraphOpt } from "../src/passes/mir-opt/mir-opt";

function countInstOp(fn: MirFunc, op: i32): i32 {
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

export function test_egraph_std_rewrite_core(): i32 {
  let eg = egraphNew();
  let x = egraphAdd(eg, EG_VAR, -1, -1, 0 as i64);
  let y = egraphAdd(eg, EG_VAR, -1, -1, 1 as i64);
  let z = egraphAdd(eg, EG_VAR, -1, -1, 2 as i64);
  let c0 = egraphAdd(eg, EG_CONST, -1, -1, 0 as i64);
  let c1 = egraphAdd(eg, EG_CONST, -1, -1, 1 as i64);

  // Hashcons deduplication: adding the exact same node returns the same e-class.
  let xDup = egraphAdd(eg, EG_VAR, -1, -1, 0 as i64);
  if (xDup != x) return 1;
  let nodesBefore = egraphNodeCount(eg);
  let c1Dup = egraphAdd(eg, EG_CONST, -1, -1, 1 as i64);
  if (c1Dup != c1 || egraphNodeCount(eg) != nodesBefore) return 2;

  // Build ((x * 1) + 0) + ((y - y) + (z * 0)) -> simplifies to `x` (cost 1)
  let xm1 = egraphAdd(eg, EG_MUL, x, c1, 0 as i64);
  let left = egraphAdd(eg, EG_ADD, xm1, c0, 0 as i64);
  let ymy = egraphAdd(eg, EG_SUB, y, y, 0 as i64);
  let zm0 = egraphAdd(eg, EG_MUL, z, c0, 0 as i64);
  let right = egraphAdd(eg, EG_ADD, ymy, zm0, 0 as i64);
  let root = egraphAdd(eg, EG_ADD, left, right, 0 as i64);

  let costBefore = egraphCost(eg, root, 0);
  if (costBefore <= 1) return 3;
  let iters = egraphSaturate(eg, 8);
  if (iters <= 0) return 4;
  let costAfter = egraphCost(eg, root, 0);
  if (costAfter != 1) return 5;
  if (egraphFind(eg, root) != egraphFind(eg, x)) return 6;

  let out = new ByteBuffer(64);
  egraphExtractStr(eg, root, out, 0);
  if (out.len != 1) return 7;
  unsafe {
    if (out.data[0] != 120u8) return 8; // 'x'
  }

  // Congruence closure test: union(a, b) => union(add(a, c), add(b, c))
  let eg2 = egraphNew();
  let a = egraphAdd(eg2, EG_VAR, -1, -1, 0 as i64);
  let b = egraphAdd(eg2, EG_VAR, -1, -1, 1 as i64);
  let c = egraphAdd(eg2, EG_VAR, -1, -1, 2 as i64);
  let ac = egraphAdd(eg2, EG_ADD, a, c, 0 as i64);
  let bc = egraphAdd(eg2, EG_ADD, b, c, 0 as i64);
  if (egraphFind(eg2, ac) == egraphFind(eg2, bc)) return 9;
  if (egraphUnion(eg2, a, b) != 1) return 10;
  let cong = egraphRebuild(eg2);
  if (cong < 1) return 11;
  if (egraphFind(eg2, ac) != egraphFind(eg2, bc)) return 12;
  if (egraphClassCount(eg2) < 5) return 13;
  return 0;
}

export function test_egraph_phase_ordering_and_trace(): i32 {
  let err = new ByteBuffer(256);
  setEgraphCostTarget(EGRAPH_COST_WASM);
  setEgraphTrace(true);
  clearEgraphTrace();

  let mod = new MirModule();
  let fn = new MirFunc(0, "po_fn" as usize, 5, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let x = bld.addFuncParam(TY_MIR_I32);
  let y = bld.addFuncParam(TY_MIR_I32);
  let z = bld.addFuncParam(TY_MIR_I32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);

  // ((x * 8) / 1) + (y - y) + (z ^ z) -> x << 3
  let c8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 8 as i64, 0);
  let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let mul8 = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, x, c8);
  let div1 = bld.appendInst2(MIR_OP_SDIV, TY_MIR_I32, 0, 0, 0 as i64, 0, mul8, c1);
  let ymy = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, y, y);
  let s1 = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, div1, ymy);
  let zxz = bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, z, z);
  let res = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s1, zxz);
  bld.setTermRet(bb0, res);

  if (verifyMir(mod, err) != 0) return 1;
  let rw = mirRunEgraph(mod, fn, false);
  if (rw < 4) return 2;
  mirRunFuncDce(mod, fn);
  if (verifyMir(mod, err) != 0) return 3;

  if (countInstOp(fn, MIR_OP_SHL) != 1) return 4;
  if (countInstOp(fn, MIR_OP_MUL) != 0) return 5;
  if (countInstOp(fn, MIR_OP_SDIV) != 0) return 6;
  if (countInstOp(fn, MIR_OP_SUB) != 0) return 7;
  if (countInstOp(fn, MIR_OP_ADD) != 0) return 8;
  if (countInstOp(fn, MIR_OP_XOR) != 0) return 9;

  // Verify trace recorded entries with valid ruleId and hashes
  let tc = getEgraphTraceCount();
  if (tc <= 0) return 10;
  let foundRule = false;
  for (let i = 0; i < tc; i += 1) {
    let rid = getEgraphTraceRuleId(i);
    if (rid > 0 && (getEgraphTraceBeforeHash(i) != 0u64 || getEgraphTraceAfterHash(i) != 0u64)) {
      foundRule = true;
      break;
    }
  }
  if (!foundRule) return 11;
  if (getEgraphRewriteCount() <= 0) return 12;

  setEgraphTrace(false);
  let tcFrozen = getEgraphTraceCount();
  mirRunEgraph(mod, fn, false);
  if (getEgraphTraceCount() != tcFrozen) return 13;
  return 0;
}

export function test_egraph_bitwise_and_strength_reduction(): i32 {
  let err = new ByteBuffer(256);
  setEgraphCostTarget(EGRAPH_COST_X64);

  let mod = new MirModule();
  let fn = new MirFunc(0, "bw_fn" as usize, 5, TY_MIR_VOID, TY_MIR_U32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let u = bld.addFuncParam(TY_MIR_U32);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);

  // Bitwise identities on u: (((u & -1) | 0) ^ 0) << 0 >> 0 -> u, plus u & u, u | u
  let cm1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, -1 as i64, 0);
  let c0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 0 as i64, 0);
  let c2 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 2 as i64, 0);
  let c8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 8 as i64, 0);
  let c16 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U32, 0, 0, 16 as i64, 0);
  let a1 = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, 0, u, cm1);
  let a2 = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, 0, a1, c0);
  let a3 = bld.appendInst2(MIR_OP_XOR, TY_MIR_U32, 0, 0, 0 as i64, 0, a2, c0);
  let a4 = bld.appendInst2(MIR_OP_SHL, TY_MIR_U32, 0, 0, 0 as i64, 0, a3, c0);
  let a5 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_U32, 0, 0, 0 as i64, 0, a4, c0);
  let a6 = bld.appendInst2(MIR_OP_AND, TY_MIR_U32, 0, 0, 0 as i64, 0, a5, a5);
  let a7 = bld.appendInst2(MIR_OP_OR, TY_MIR_U32, 0, 0, 0 as i64, 0, a6, a6);
  // x * 2 -> x + x (cost 1 < shl 2 < mul 4)
  let m2 = bld.appendInst2(MIR_OP_MUL, TY_MIR_U32, 0, 0, 0 as i64, 0, a7, c2);
  // unsigned udiv(m2, 8) -> lshr(m2, 3), unsigned urem(d, 16) -> and(d, 15)
  let d = bld.appendInst2(MIR_OP_UDIV, TY_MIR_U32, 0, 0, 0 as i64, 0, m2, c8);
  let rem = bld.appendInst2(MIR_OP_UREM, TY_MIR_U32, 0, 0, 0 as i64, 0, d, c16);
  bld.setTermRet(bb0, rem);

  if (verifyMir(mod, err) != 0) return 1;
  mirRunEgraph(mod, fn, false);
  mirRunFuncDce(mod, fn);
  if (verifyMir(mod, err) != 0) return 2;

  if (countInstOp(fn, MIR_OP_ADD) != 1) return 3;   // u * 2 -> u + u
  if (countInstOp(fn, MIR_OP_MUL) != 0) return 4;
  if (countInstOp(fn, MIR_OP_UDIV) != 0) return 5;
  if (countInstOp(fn, MIR_OP_UREM) != 0) return 6;
  if (countInstOp(fn, MIR_OP_LSHR) != 1) return 7;
  if (countInstOp(fn, MIR_OP_AND) != 1) return 8;
  if (countInstOp(fn, MIR_OP_OR) != 0) return 9;
  if (countInstOp(fn, MIR_OP_XOR) != 0) return 10;

  // Signed sdiv / srem must NOT be shifted or masked!
  let mod2 = new MirModule();
  let fn2 = new MirFunc(0, "sdiv_fn" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod2.addFunc(fn2);
  let b2 = new MirBuilder(mod2, fn2);
  let sx = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb2 = b2.addBlock(r2);
  let sc4 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 4 as i64, 0);
  let sc8 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 8 as i64, 0);
  let sd = b2.appendInst2(MIR_OP_SDIV, TY_MIR_I32, 0, 0, 0 as i64, 0, sx, sc4);
  let sr = b2.appendInst2(MIR_OP_SREM, TY_MIR_I32, 0, 0, 0 as i64, 0, sd, sc8);
  b2.setTermRet(bb2, sr);

  mirRunEgraph(mod2, fn2, false);
  if (verifyMir(mod2, err) != 0) return 11;
  if (countInstOp(fn2, MIR_OP_SDIV) != 1) return 12;
  if (countInstOp(fn2, MIR_OP_SREM) != 1) return 13;
  if (countInstOp(fn2, MIR_OP_ASHR) != 0) return 14;
  if (countInstOp(fn2, MIR_OP_AND) != 0) return 15;

  // Associative constant folding: (x + 3) + 4 -> x + 7
  let mod3 = new MirModule();
  let fn3 = new MirFunc(0, "assoc_fn" as usize, 8, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod3.addFunc(fn3);
  let b3 = new MirBuilder(mod3, fn3);
  let ax = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb3 = b3.addBlock(r3);
  let k3 = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 3 as i64, 0);
  let k4 = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 4 as i64, 0);
  let t1 = b3.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, ax, k3);
  let t2 = b3.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, t1, k4);
  b3.setTermRet(bb3, t2);

  mirRunEgraph(mod3, fn3, false);
  mirRunFuncDce(mod3, fn3);
  if (verifyMir(mod3, err) != 0) return 16;
  if (countInstOp(fn3, MIR_OP_ADD) != 1) return 17;
  return 0;
}

export function test_egraph_fp_ieee_and_security_safety(): i32 {
  let err = new ByteBuffer(256);

  // Build f(a, b, c) = (a - a) + (a * b + c)
  let mod = new MirModule();
  let fn = new MirFunc(0, "fp_fn" as usize, 5, TY_MIR_VOID, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let a = bld.addFuncParam(TY_MIR_F64);
  let b = bld.addFuncParam(TY_MIR_F64);
  let c = bld.addFuncParam(TY_MIR_F64);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r);
  let d = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, a, a);
  let prod = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
  let fmaCand = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, prod, c);
  let sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, d, fmaCand);
  bld.setTermRet(bb0, sum);

  // Strict IEEE-754 (fastMath = false): NONE of fsub(a,a), fmul+fadd may be rewritten!
  setEgraphCostTarget(EGRAPH_COST_WGSL);
  let rwStrict = mirRunEgraph(mod, fn, false);
  if (rwStrict != 0) return 1;
  if (countInstOp(fn, MIR_OP_FSUB) != 1) return 2;
  if (countInstOp(fn, MIR_OP_FMA) != 0) return 3;
  if (verifyMir(mod, err) != 0) return 4;

  // fastMath = true on WASM: fsub(a, a) -> 0.0, but FMA NOT fused (WASM lacks native FMA)!
  setEgraphCostTarget(EGRAPH_COST_WASM);
  let rwFastWasm = mirRunEgraph(mod, fn, true);
  if (rwFastWasm <= 0) return 5;
  mirRunFuncDce(mod, fn);
  if (countInstOp(fn, MIR_OP_FSUB) != 0) return 6;
  if (countInstOp(fn, MIR_OP_FMA) != 0) return 7;
  if (verifyMir(mod, err) != 0) return 8;

  // fastMath = true on WGSL / X64 / C23: FMA IS fused (strictly cheaper)!
  let modFma = new MirModule();
  let fnFma = new MirFunc(0, "fma_fn" as usize, 6, TY_MIR_VOID, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modFma.addFunc(fnFma);
  let bf = new MirBuilder(modFma, fnFma);
  let fa = bf.addFuncParam(TY_MIR_F64);
  let fb = bf.addFuncParam(TY_MIR_F64);
  let fc = bf.addFuncParam(TY_MIR_F64);
  let rf = bf.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bbf = bf.addBlock(rf);
  let fp = bf.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, fa, fb);
  let fs = bf.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, fp, fc);
  bf.setTermRet(bbf, fs);

  setEgraphCostTarget(EGRAPH_COST_C23);
  mirRunEgraph(modFma, fnFma, true);
  mirRunFuncDce(modFma, fnFma);
  if (verifyMir(modFma, err) != 0) return 9;
  if (countInstOp(fnFma, MIR_OP_FMA) != 1) return 10;
  if (countInstOp(fnFma, MIR_OP_FMUL) != 0) return 11;

  // OVF_TRAP and SEC_SECRET ops must be preserved!
  let modSec = new MirModule();
  let fnSec = new MirFunc(0, "sec_fn" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  modSec.addFunc(fnSec);
  let bs = new MirBuilder(modSec, fnSec);
  let px = bs.addFuncParam(TY_MIR_I32);
  let ps = bs.addFuncParam(TY_MIR_I32);
  bs.setValMeta(ps, 0, 0, 0, SEC_SECRET, 0);
  let rs = bs.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bbs = bs.addBlock(rs);
  let z = bs.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let tAdd = bs.appendInst2(MIR_OP_ADD, TY_MIR_I32, OVF_TRAP, 0, 0 as i64, 0, px, z);
  let sXor = bs.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, ps, ps);
  let comb = bs.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, tAdd, sXor);
  bs.setTermRet(bbs, comb);

  mirRunEgraph(modSec, fnSec, false);
  if (verifyMir(modSec, err) != 0) return 12;
  if (countInstOp(fnSec, MIR_OP_ADD) != 2) return 13; // trap add + combine add kept
  if (countInstOp(fnSec, MIR_OP_XOR) != 1) return 14; // secret xor kept

  // Toggle API check
  setEgraphOpt(false);
  if (isEgraphOpt()) return 15;
  setEgraphOpt(true);
  if (!isEgraphOpt()) return 16;

  // Full optimizeMir(level=2) integration check
  if (optimizeMir(mod, 2, true, err) != 0) return 17;
  let _keep = MIR_OP_CONST_FLOAT;
  let _keep2 = f64ToBits(0.0);
  if (_keep < 0 || _keep2 != (0 as i64)) return 0;
  return 0;
}

// End-to-end arithmetic parity kernels (executed directly on WASM-MIR, C23-MIR, and x64)
function egraphPoly(x: i32, y: i32, z: i32): i32 {
  return ((x * 8) / 1) + (y - y) + (z ^ z);
}

function egraphBitwise(x: u32): u32 {
  let a = (((x & 0xffffffffu32) | 0u32) ^ 0u32);
  let b = (a << 0u32) >> 0u32;
  let c = (b * 2u32) / 8u32;
  return (c % 16u32) + (a & a) + (b | b);
}

function egraphSignedDivRem(x: i32): i32 {
  return (x / 4) + (x % 8);
}

export function test_egraph_end_to_end_parity(): i32 {
  if (egraphPoly(7, 99, -1234) != 56) return 1;
  if (egraphPoly(-3, 42, 777) != -24) return 2;
  if (egraphBitwise(20u32) != 45u32) return 3;
  if (egraphBitwise(100u32) != 209u32) return 4;
  // Signed truncating div/rem: -7 / 4 == -1, -7 % 8 == -7 => -8
  if (egraphSignedDivRem(-7) != -8) return 5;
  if (egraphSignedDivRem(-15) != -10) return 6;
  if (egraphSignedDivRem(15) != 10) return 7;
  // IEEE-754 strict semantics: NaN - NaN must stay NaN (not 0.0!)
  let zero = 0.0;
  let nanVal = zero / zero;
  let diff = nanVal - nanVal;
  if (diff == diff) return 8;
  return 0;
}
