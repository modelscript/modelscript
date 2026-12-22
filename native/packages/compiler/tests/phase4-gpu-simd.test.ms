// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 Round 1 GPU & SIMD Unit Tests:
// - Affine loop-carried dependence analysis (GCD, Banerjee bounds, witness search)
// - Forward GPU uniformity analysis & barrier/subgroup verification on CC_KERNEL
// - CPU SIMD loop auto-vectorization (f32 SAXPY, f64 dot-product reduction, i32 add) + round-trip
// - Liveness-based byte-granular aligned static scratch buffer planner
import { ScratchPlanner } from "@modelscript/std/mem/scratch-plan";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../src/ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import { mirStructuralEqual, parseMir } from "../src/ir/mir-parse";
import { printMir } from "../src/ir/mir-print";
import { emitSpirvMir } from "../src/emit/spirv-mir";
import { emitWgslMir } from "../src/emit/wgsl-mir";
import {
  BUILTIN_LOCAL_ID_X,
  BUILTIN_THREAD_ID_X,
  BUILTIN_WORKGROUP_ID_X,
} from "../src/ir/types";
import {
  CC_DEFAULT,
  CC_KERNEL,
  EFF_ALL,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FMUL,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_STORE,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_VEC_OP,
  REG_SEQ,
  SG_REDUCE_ADD_F32,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { verifyMir } from "../src/ir/mir-verify";
import {
  analyzeAffineDependence,
  analyzeMirLoopDependence,
  DEP_BOUNDS_DISJOINT,
  DEP_CARRIED,
  DEP_GCD_DISJOINT,
  DEP_LOOP_INDEPENDENT,
} from "../src/passes/mir-opt/mir-dependence";
import { mirAnalyzeUniformity } from "../src/passes/mir-opt/mir-uniformity";
import { mirRunVectorize, setVecFastMath } from "../src/passes/mir-opt/mir-vectorize";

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

export function test_affine_dependence(): i32 {
  // 2*i vs 2*j + 1 -> GCD disjoint
  let r1 = analyzeAffineDependence(2, 0, 2, 1, 0, 64, true);
  if (r1.dependent || r1.reason != DEP_GCD_DISJOINT) return 1;

  // i vs i -> loop-independent
  let r2 = analyzeAffineDependence(1, 0, 1, 0, 0, 64, true);
  if (r2.dependent || r2.reason != DEP_LOOP_INDEPENDENT) return 2;

  // i vs j + 100 on [0, 15] -> bounds disjoint
  let r3 = analyzeAffineDependence(1, 0, 1, 100, 0, 15, true);
  if (r3.dependent || r3.reason != DEP_BOUNDS_DISJOINT) return 3;

  // i vs j - 1 on [0, 15] -> loop-carried dependence with witness (i=0, j=1 or i=1, j=0)
  let r4 = analyzeAffineDependence(1, 0, 1, -1, 0, 15, true);
  if (!r4.dependent || r4.reason != DEP_CARRIED || !r4.hasWitness) return 4;
  if (r4.witnessI == r4.witnessJ) return 5;
  if (r4.witnessI != r4.witnessJ - 1) return 6;

  return 0;
}

export function test_gpu_uniformity_and_barrier(): i32 {
  // 1. Valid kernel: branch on workgroup_id_x (uniform) containing barrier + subgroup reduce
  let modOk = new MirModule();
  let kOk = new MirFunc(0, "valid_kernel" as usize, 12, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, EFF_ALL);
  kOk.wgSizeX = 64; kOk.wgSizeY = 1; kOk.wgSizeZ = 1;
  modOk.addFunc(kOk);
  let bOk = new MirBuilder(modOk, kOk);
  let rOk = bOk.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bOk.addBlock(rOk);
  let bbThen = bOk.addBlock(rOk);
  let bbMerge = bOk.addBlock(rOk);

  bOk.positionAtBlock(bb0);
  let wgId = bOk.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_WORKGROUP_ID_X, 0 as i64, 0);
  let c10 = bOk.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 10 as i64, 0);
  let uCond = bOk.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, wgId, c10);
  bOk.setTermBr(bb0, uCond, bbThen, 0, 0, bbMerge, 0, 0);

  bOk.positionAtBlock(bbThen);
  bOk.appendInst0(MIR_OP_BARRIER, TY_MIR_VOID, 0, 0, 0 as i64, 0);
  let fv = bOk.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(1.0), 0);
  bOk.appendInst1(MIR_OP_SUBGROUP_OP, TY_MIR_F32, 0, SG_REDUCE_ADD_F32, 0 as i64, 0, fv);
  bOk.setTermJmp(bbThen, bbMerge, 0, 0);

  bOk.positionAtBlock(bbMerge);
  bOk.setTermRet(bbMerge, -1);
  mirAnalyzeFunc(kOk);

  let errOk = new ByteBuffer(128);
  if (mirAnalyzeUniformity(modOk, kOk, errOk) != 0) return 1;
  if (verifyMir(modOk, errOk) != 0) return 2;

  // 2. Invalid kernel: branch on local_id_x (divergent) containing barrier
  let modBad = new MirModule();
  let kBad = new MirFunc(0, "bad_barrier_kernel" as usize, 18, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, EFF_ALL);
  kBad.wgSizeX = 64; kBad.wgSizeY = 1; kBad.wgSizeZ = 1;
  modBad.addFunc(kBad);
  let bBad = new MirBuilder(modBad, kBad);
  let rBad = bBad.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let d0 = bBad.addBlock(rBad);
  let dThen = bBad.addBlock(rBad);
  let dMerge = bBad.addBlock(rBad);

  bBad.positionAtBlock(d0);
  let lid = bBad.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_LOCAL_ID_X, 0 as i64, 0);
  let c16 = bBad.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 16 as i64, 0);
  let dCond = bBad.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, lid, c16);
  bBad.setTermBr(d0, dCond, dThen, 0, 0, dMerge, 0, 0);

  bBad.positionAtBlock(dThen);
  bBad.appendInst0(MIR_OP_BARRIER, TY_MIR_VOID, 0, 0, 0 as i64, 0);
  bBad.setTermJmp(dThen, dMerge, 0, 0);

  bBad.positionAtBlock(dMerge);
  bBad.setTermRet(dMerge, -1);
  mirAnalyzeFunc(kBad);

  let errBad = new ByteBuffer(128);
  if (mirAnalyzeUniformity(modBad, kBad, errBad) == 0) return 3;
  if (verifyMir(modBad, errBad) == 0) return 4;

  // 3. Invalid kernel: subgroup op under divergent control flow
  let modBadSg = new MirModule();
  let kBadSg = new MirFunc(0, "bad_sg_kernel" as usize, 13, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, EFF_ALL);
  kBadSg.wgSizeX = 32; kBadSg.wgSizeY = 1; kBadSg.wgSizeZ = 1;
  modBadSg.addFunc(kBadSg);
  let bSg = new MirBuilder(modBadSg, kBadSg);
  let rSg = bSg.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let s0 = bSg.addBlock(rSg);
  let sThen = bSg.addBlock(rSg);
  let sMerge = bSg.addBlock(rSg);
  bSg.positionAtBlock(s0);
  let slid = bSg.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_LOCAL_ID_X, 0 as i64, 0);
  let sc8 = bSg.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 8 as i64, 0);
  let sCond = bSg.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, slid, sc8);
  bSg.setTermBr(s0, sCond, sThen, 0, 0, sMerge, 0, 0);
  bSg.positionAtBlock(sThen);
  let sfv = bSg.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(2.0), 0);
  bSg.appendInst1(MIR_OP_SUBGROUP_OP, TY_MIR_F32, 0, SG_REDUCE_ADD_F32, 0 as i64, 0, sfv);
  bSg.setTermJmp(sThen, sMerge, 0, 0);
  bSg.positionAtBlock(sMerge);
  bSg.setTermRet(sMerge, -1);
  mirAnalyzeFunc(kBadSg);
  if (mirAnalyzeUniformity(modBadSg, kBadSg, null) == 0) return 5;

  return 0;
}

export function test_mir_auto_vectorize_and_roundtrip(): i32 {
  let mod = new MirModule();

  // 1. f32 SAXPY loop: for (i = 0; i < n; i++) y[i] = a * x[i] + y[i]
  let fSax = new MirFunc(0, "saxpy_f32" as usize, 9, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fSax);
  let b1 = new MirBuilder(mod, fSax);
  let pX = b1.addFuncParam(TY_MIR_PTR_U8);
  let pY = b1.addFuncParam(TY_MIR_PTR_U8);
  let pA = b1.addFuncParam(TY_MIR_F32);
  let pN = b1.addFuncParam(TY_MIR_I32);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre1 = b1.addBlock(r1);
  let hdr1 = b1.addBlock(r1);
  let body1 = b1.addBlock(r1);
  let exit1 = b1.addBlock(r1);
  b1.positionAtBlock(pre1);
  let zero1 = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let one1 = b1.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let pa1 = fSax.argCount;
  fSax.pushArg(zero1);
  b1.setTermJmp(pre1, hdr1, pa1, 1);
  let iv1 = b1.addBlockParam(hdr1, TY_MIR_I32);
  b1.positionAtBlock(hdr1);
  let c1 = b1.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv1, pN);
  b1.setTermBr(hdr1, c1, body1, 0, 0, exit1, 0, 0);
  b1.positionAtBlock(body1);
  let pxAddr = b1.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pX, iv1);
  let pyAddr = b1.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pY, iv1);
  let vx = b1.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, pxAddr);
  let vy = b1.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, pyAddr);
  let prod = b1.appendInst2(MIR_OP_FMUL, TY_MIR_F32, 0, 0, 0 as i64, 0, pA, vx);
  let sum = b1.appendInst2(MIR_OP_FADD, TY_MIR_F32, 0, 0, 0 as i64, 0, prod, vy);
  b1.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, pyAddr, sum);
  let iv1Next = b1.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv1, one1);
  let ba1 = fSax.argCount;
  fSax.pushArg(iv1Next);
  b1.setTermJmp(body1, hdr1, ba1, 1);
  b1.positionAtBlock(exit1);
  b1.setTermRet(exit1, -1);
  mirAnalyzeFunc(fSax);

  let dep1 = analyzeMirLoopDependence(mod, fSax, hdr1);
  if (!dep1.canVectorize || dep1.elemTy != TY_MIR_F32 || dep1.vecWidth != 4) return 1;
  if (mirRunVectorize(mod, fSax) != 1) return 2;
  if (countMirOp(fSax, MIR_OP_VEC_OP) < 5) return 3;
  computeFuncCanonicalHash(mod, fSax);

  // 2. f64 dot-product sum reduction loop
  let fDot = new MirFunc(1, "dot_f64" as usize, 7, TY_MIR_VOID, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fDot);
  let b2 = new MirBuilder(mod, fDot);
  let dX = b2.addFuncParam(TY_MIR_PTR_U8);
  let dY = b2.addFuncParam(TY_MIR_PTR_U8);
  let dN = b2.addFuncParam(TY_MIR_I32);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre2 = b2.addBlock(r2);
  let hdr2 = b2.addBlock(r2);
  let body2 = b2.addBlock(r2);
  let exit2 = b2.addBlock(r2);
  b2.positionAtBlock(pre2);
  let z2 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o2 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let zf2 = b2.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(0.0), 0);
  let pa2 = fDot.argCount;
  fDot.pushArg(z2);
  fDot.pushArg(zf2);
  b2.setTermJmp(pre2, hdr2, pa2, 2);
  let iv2 = b2.addBlockParam(hdr2, TY_MIR_I32);
  let acc2 = b2.addBlockParam(hdr2, TY_MIR_F64);
  b2.positionAtBlock(hdr2);
  let c2 = b2.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv2, dN);
  b2.setTermBr(hdr2, c2, body2, 0, 0, exit2, 0, 0);
  b2.positionAtBlock(body2);
  let ax2 = b2.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0, dX, iv2);
  let ay2 = b2.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0, dY, iv2);
  let lx2 = b2.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, ax2);
  let ly2 = b2.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, ay2);
  let mp2 = b2.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, lx2, ly2);
  let acc2Next = b2.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, acc2, mp2);
  let iv2Next = b2.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv2, o2);
  let ba2 = fDot.argCount;
  fDot.pushArg(iv2Next);
  fDot.pushArg(acc2Next);
  b2.setTermJmp(body2, hdr2, ba2, 2);
  b2.positionAtBlock(exit2);
  b2.setTermRet(exit2, acc2);
  mirAnalyzeFunc(fDot);

  setVecFastMath(true);
  let dotVec = mirRunVectorize(mod, fDot);
  setVecFastMath(false);
  if (dotVec != 1) return 4;
  computeFuncCanonicalHash(mod, fDot);

  // 3. i32 elementwise add loop
  let fI32 = new MirFunc(2, "add_i32" as usize, 7, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fI32);
  let b3 = new MirBuilder(mod, fI32);
  let iA = b3.addFuncParam(TY_MIR_PTR_U8);
  let iB = b3.addFuncParam(TY_MIR_PTR_U8);
  let iO = b3.addFuncParam(TY_MIR_PTR_U8);
  let iN = b3.addFuncParam(TY_MIR_I32);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre3 = b3.addBlock(r3);
  let hdr3 = b3.addBlock(r3);
  let body3 = b3.addBlock(r3);
  let exit3 = b3.addBlock(r3);
  b3.positionAtBlock(pre3);
  let z3 = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o3 = b3.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let pa3 = fI32.argCount;
  fI32.pushArg(z3);
  b3.setTermJmp(pre3, hdr3, pa3, 1);
  let iv3 = b3.addBlockParam(hdr3, TY_MIR_I32);
  b3.positionAtBlock(hdr3);
  let c3 = b3.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv3, iN);
  b3.setTermBr(hdr3, c3, body3, 0, 0, exit3, 0, 0);
  b3.positionAtBlock(body3);
  let aa3 = b3.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, iA, iv3);
  let ab3 = b3.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, iB, iv3);
  let ao3 = b3.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, iO, iv3);
  let va3 = b3.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, aa3);
  let vb3 = b3.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ab3);
  let vs3 = b3.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, va3, vb3);
  b3.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ao3, vs3);
  let iv3Next = b3.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv3, o3);
  let ba3 = fI32.argCount;
  fI32.pushArg(iv3Next);
  b3.setTermJmp(body3, hdr3, ba3, 1);
  b3.positionAtBlock(exit3);
  b3.setTermRet(exit3, -1);
  mirAnalyzeFunc(fI32);

  if (mirRunVectorize(mod, fI32) != 1) return 5;
  computeFuncCanonicalHash(mod, fI32);

  // Verify + print/parse/structural-equal round-trip
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 6;
  let printed = printMir(mod);
  let parsed = parseMir(printed.data as usize, printed.len as i32, err);
  if (parsed == null) return 7;
  let pm = parsed;
  if (verifyMir(pm, err) != 0) return 8;
  if (!mirStructuralEqual(mod, pm, err)) return 9;

  return 0;
}

export function test_scratch_planner_liveness_packing(): i32 {
  let sp = new ScratchPlanner(8);
  let b0 = sp.addBuffer(256, 16, 0, 2);
  let b1 = sp.addBuffer(128, 16, 1, 3);
  let b2 = sp.addBuffer(256, 16, 3, 5); // does NOT overlap b0 (lastUse=2 < def=3)
  let b3 = sp.addBuffer(64, 8, 4, 6);
  let b4 = sp.addBuffer(128, 16, 6, 7);  // does NOT overlap b0, b1, b2

  let peak = sp.plan();
  if (!sp.verifyNoOverlap()) return 1;
  if (peak <= 0) return 2;
  if (sp.totalBytes() >= sp.naiveTotalBytes()) return 3;
  // b0 and b2 should be able to reuse space (peak <= 512 vs naive 832)
  if (peak > 512) return 4;
  if (sp.offsetOf(b0) < 0 || sp.offsetOf(b1) < 0 || sp.offsetOf(b2) < 0 || sp.offsetOf(b3) < 0 || sp.offsetOf(b4) < 0) return 5;
  return 0;
}

function bufContains(buf: ByteBuffer, needle: u8*, needleLen: i32): bool {
  let n = buf.len as i32;
  if (needleLen <= 0 || needleLen > n) return false;
  let data = buf.data;
  for (let i = 0; i <= n - needleLen; i += 1) {
    let ok = true;
    for (let j = 0; j < needleLen; j += 1) {
      unsafe {
        if (data[i + j] != needle[j]) {
          ok = false;
          break;
        }
      }
    }
    if (ok) return true;
  }
  return false;
}

function readU32LE(buf: ByteBuffer, byteOff: i32): i32 {
  let d = buf.data;
  unsafe {
    return (d[byteOff] as i32) |
      ((d[byteOff + 1] as i32) << 8) |
      ((d[byteOff + 2] as i32) << 16) |
      ((d[byteOff + 3] as i32) << 24);
  }
}

export function test_wgsl_and_spirv_mir_emit(): i32 {
  let mod = new MirModule();
  let k = new MirFunc(0, "vec_add_kernel" as usize, 14, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, EFF_ALL);
  k.wgSizeX = 64; k.wgSizeY = 1; k.wgSizeZ = 1;
  mod.addFunc(k);
  let b = new MirBuilder(mod, k);
  let ptrF32 = mod.internPtrType(TY_MIR_F32, 0);
  let pA = b.addFuncParam(ptrF32);
  let pB = b.addFuncParam(ptrF32);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = b.addBlock(reg);
  let bbBody = b.addBlock(reg);
  let bbExit = b.addBlock(reg);

  b.positionAtBlock(bb0);
  let gid = b.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_THREAD_ID_X, 0 as i64, 0);
  let inBounds = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, gid, pN);
  b.setTermBr(bb0, inBounds, bbBody, 0, 0, bbExit, 0, 0);

  b.positionAtBlock(bbBody);
  let addrA = b.appendInst2(MIR_OP_INDEX_ADDR, ptrF32, 0, 4, 0 as i64, 0, pA, gid);
  let addrB = b.appendInst2(MIR_OP_INDEX_ADDR, ptrF32, 0, 4, 0 as i64, 0, pB, gid);
  let va = b.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, addrA);
  let vb = b.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, addrB);
  let sum = b.appendInst2(MIR_OP_FADD, TY_MIR_F32, 0, 0, 0 as i64, 0, va, vb);
  b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addrB, sum);
  b.setTermJmp(bbBody, bbExit, 0, 0);

  b.positionAtBlock(bbExit);
  b.setTermRet(bbExit, -1);
  mirAnalyzeFunc(k);

  let err = new ByteBuffer(128);
  if (verifyMir(mod, err) != 0) return 1;

  let wgsl = emitWgslMir(mod);
  if (!bufContains(wgsl, "@compute" as u8*, 8)) return 2;
  if (!bufContains(wgsl, "@workgroup_size(64, 1, 1)" as u8*, 25)) return 3;

  let spv = emitSpirvMir(mod);
  if (spv.len < 20) return 4;
  if ((spv.len & 3) != 0) return 5;
  if (readU32LE(spv, 0) != 0x07230203) return 6;
  if (readU32LE(spv, 4) != 0x00010300) return 7;
  return 0;
}
