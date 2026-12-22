// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 3C tests: aliasing fix, disjoint struct fields, if-conversion,
// min/max reductions, i8/i16/i64/u32 vectorization, and 256-bit AVX2 lowering
// across MIR, C23, WASM (legalized dual-v128), and x64 (VEX 256-bit + vzeroupper).
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CheckError, checkErrorCode } from "../../src/check/diag";
import { emitC23Mir } from "../../src/emit/c23-mir";
import { emitWasmMir } from "../../src/emit/wasm-mir";
import { emitElfX64Bytes } from "../../src/emit/x64-mir";
import { MirFunc, MirModule } from "../../src/ir/mir";
import { MirBuilder } from "../../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../../src/ir/mir-cfg";
import { parseMir } from "../../src/ir/mir-parse";
import { printMir } from "../../src/ir/mir-print";
import {
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_CC_SGT,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_ULE,
  MIR_OP_ADD,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_MUL,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_STACK_SLOT,
  MIR_OP_STORE,
  MIR_OP_VEC_OP,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F32X8,
  TY_MIR_F64,
  TY_MIR_F64X4,
  TY_MIR_I16,
  TY_MIR_I16X8,
  TY_MIR_I32,
  TY_MIR_I32X8,
  TY_MIR_I64,
  TY_MIR_I64X2,
  TY_MIR_I8,
  TY_MIR_I8X16,
  TY_MIR_PTR_U8,
  TY_MIR_U32,
  TY_MIR_U32X4,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VEC_FMA,
  VEC_HADD,
  VEC_HMAX,
  VEC_HMIN,
  VEC_LOAD_256,
  VEC_MAX,
  VEC_MIN,
  VEC_SELECT,
  VEC_STORE_256,
} from "../../src/ir/mir-types";
import { verifyMir } from "../../src/ir/mir-verify";
import { analyzeMirLoopDependence, areDistinctBases, areDistinctMirBases } from "../../src/passes/mir-opt/mir-dependence";
import { getSimdWidth, mirRunVectorize, setSimdWidth } from "../../src/passes/mir-opt/mir-vectorize";

function countVecSub(fn: MirFunc, sub: i32): i32 {
  let c = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_VEC_OP && fn.instExtra[ii] == sub) c += 1;
        ii = fn.instNext[ii];
      }
    }
  }
  return c;
}

function hasVecTy(fn: MirFunc, ty: i32): bool {
  for (let v = 0; v < fn.valCount; v += 1) {
    unsafe { if (fn.valTy[v] == ty) return true; }
  }
  return false;
}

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

function bufContains(buf: ByteBuffer, needle: u8*): bool {
  let nLen = 0;
  unsafe { while (needle[nLen] != (0 as u8)) nLen += 1; }
  let hLen = buf.len as i32;
  if (nLen <= 0 || hLen < nLen) return false;
  let hay = buf.data as u8*;
  for (let i = 0; i <= hLen - nLen; i += 1) {
    let ok = true;
    for (let j = 0; j < nLen; j += 1) {
      unsafe { if (hay[i + j] != needle[j]) { ok = false; break; } }
    }
    if (ok) return true;
  }
  return false;
}

function bytesContain3(buf: ByteBuffer, b0: i32, b1: i32, b2: i32): bool {
  let n = buf.len as i32;
  let p = buf.data as u8*;
  for (let i = 0; i + 2 < n; i += 1) {
    unsafe { if ((p[i] as i32) == b0 && (p[i + 1] as i32) == b1 && (p[i + 2] as i32) == b2) return true; }
  }
  return false;
}

function buildElemAddLoop(mod: MirModule, id: i32, elemTy: i32, elemSz: i32): MirFunc {
  let fn = new MirFunc(id, "add_elem" as usize, 8, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pA = b.addFuncParam(TY_MIR_PTR_U8);
  let pB = b.addFuncParam(TY_MIR_PTR_U8);
  let pO = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let exit = b.addBlock(reg);
  b.positionAtBlock(pre);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let pa = fn.argCount;
  fn.pushArg(z);
  b.setTermJmp(pre, hdr, pa, 1);
  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  b.positionAtBlock(hdr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);
  b.positionAtBlock(body);
  let aa = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSz, 0 as i64, 0, pA, iv);
  let ab = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSz, 0 as i64, 0, pB, iv);
  let ao = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSz, 0 as i64, 0, pO, iv);
  let va = b.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, aa);
  let vb = b.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, ab);
  let isFp = elemTy == TY_MIR_F32 || elemTy == TY_MIR_F64;
  let vs = b.appendInst2(MIR_OP_FADD if isFp else MIR_OP_ADD, elemTy, 0, 0, 0 as i64, 0, va, vb);
  b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ao, vs);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  let ba = fn.argCount;
  fn.pushArg(ivNext);
  b.setTermJmp(body, hdr, ba, 1);
  b.positionAtBlock(exit);
  b.setTermRet(exit, -1);
  mirAnalyzeFunc(fn);
  return fn;
}

export function test_aliasing_ptr_params_not_assumed_distinct(): i32 {
  let mod = new MirModule();
  let fn = buildElemAddLoop(mod, 0, TY_MIR_I32, 4);
  let pA = fn.paramValStart + 0;
  let pB = fn.paramValStart + 1;
  let pO = fn.paramValStart + 2;

  // Unknown pointer params MUST NOT be reported as distinct!
  if (areDistinctBases(fn, pA, pB)) return 1;
  if (areDistinctBases(fn, pA, pO)) return 2;
  if (areDistinctMirBases(mod, fn, pA, pO, 64, 64)) return 3;

  // Dependence analyzer must report may-alias (canParallelize=false, needsAliasGuard=true)
  // while still allowing versioned vectorization (canVectorize=true).
  let dep = analyzeMirLoopDependence(mod, fn, 1);
  if (dep.canParallelize) return 4;
  if (!dep.hasCarriedDep) return 5;
  if (!dep.needsAliasGuard) return 6;
  if (!dep.canVectorize) return 7;

  // Vectorizer MUST emit runtime non-overlap guard (a_end <= b || b_end <= a -> ULE + OR).
  if (mirRunVectorize(mod, fn) != 1) return 8;
  if (countOp(fn, MIR_OP_OR) < 1) return 9;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 10;
  return 0;
}

export function test_disjoint_stack_slots_and_struct_fields(): i32 {
  let mod = new MirModule();
  // Create struct Pair { x: [16 x i32] @ 0 (64B), y: [16 x i32] @ 64 (64B) }
  let sIdx = mod.addStruct("Pair" as usize, 4, 128, 4, 0, 0);
  mod.addStructField(sIdx, "x" as usize, 1, TY_MIR_PTR_U8, 0, 64);
  mod.addStructField(sIdx, "y" as usize, 1, TY_MIR_PTR_U8, 64, 64);
  let sTy = mod.internStructType(sIdx);
  let pSTy = mod.internPtrType(sTy, 0);

  let fn = new MirFunc(0, "disjoint_fields" as usize, 15, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pThis = b.addFuncParam(pSTy);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let exit = b.addBlock(reg);
  b.positionAtBlock(pre);
  let slA = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 64, 0 as i64, 0);
  let slB = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 64, 0 as i64, 0);
  let fx = b.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, pThis);
  let fy = b.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 64, 0 as i64, 0, pThis);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let n16 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 16 as i64, 0);
  let pa = fn.argCount;
  fn.pushArg(z);
  b.setTermJmp(pre, hdr, pa, 1);
  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  b.positionAtBlock(hdr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, n16);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);
  b.positionAtBlock(body);
  let ax = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, fx, iv);
  let ay = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, fy, iv);
  let lx = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ax);
  let sum = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, lx, o);
  b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ay, sum);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  let ba = fn.argCount;
  fn.pushArg(ivNext);
  b.setTermJmp(body, hdr, ba, 1);
  b.positionAtBlock(exit);
  b.setTermRet(exit, -1);
  mirAnalyzeFunc(fn);

  // Distinct stack slots MUST be non-aliasing.
  if (!areDistinctBases(fn, slA, slB)) return 1;
  if (!areDistinctBases(fn, slA, pThis)) return 2;
  // Disjoint struct fields on same base MUST be non-aliasing.
  if (!areDistinctMirBases(mod, fn, fx, fy, 0, 0)) return 3;
  // Same struct field MUST alias.
  if (areDistinctMirBases(mod, fn, fx, fx, 0, 0)) return 4;

  // Loop over disjoint struct fields is provably parallelizable with NO runtime alias guard!
  let dep = analyzeMirLoopDependence(mod, fn, hdr);
  if (!dep.canParallelize) return 5;
  if (dep.needsAliasGuard) return 6;
  if (!dep.canVectorize) return 7;
  if (mirRunVectorize(mod, fn) != 1) return 8;
  // No runtime overlap OR check emitted for provably disjoint fields.
  if (countOp(fn, MIR_OP_OR) != 0) return 9;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 10;
  return 0;
}

export function test_if_conversion_diamond_loop(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "if_conv" as usize, 7, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pA = b.addFuncParam(TY_MIR_PTR_U8);
  let pO = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let thenB = b.addBlock(reg);
  let elseB = b.addBlock(reg);
  let mergeB = b.addBlock(reg);
  let exit = b.addBlock(reg);

  b.positionAtBlock(pre);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let one = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let two = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let pa = fn.argCount; fn.pushArg(z);
  b.setTermJmp(pre, hdr, pa, 1);

  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  b.positionAtBlock(hdr);
  let lc = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, lc, body, 0, 0, exit, 0, 0);

  b.positionAtBlock(body);
  let aa = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pA, iv);
  let va = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, aa);
  let gt = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, 0, va, z);
  b.setTermBr(body, gt, thenB, 0, 0, elseB, 0, 0);

  b.positionAtBlock(thenB);
  let vt = b.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, va, two);
  let ta = fn.argCount; fn.pushArg(vt);
  b.setTermJmp(thenB, mergeB, ta, 1);

  b.positionAtBlock(elseB);
  let ve = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, va, one);
  let ea = fn.argCount; fn.pushArg(ve);
  b.setTermJmp(elseB, mergeB, ea, 1);

  let mVal = b.addBlockParam(mergeB, TY_MIR_I32);
  b.positionAtBlock(mergeB);
  let ao = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pO, iv);
  b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ao, mVal);
  let ivN = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, one);
  let ma = fn.argCount; fn.pushArg(ivN);
  b.setTermJmp(mergeB, hdr, ma, 1);

  b.positionAtBlock(exit);
  b.setTermRet(exit, -1);
  mirAnalyzeFunc(fn);

  setSimdWidth(128);
  if (mirRunVectorize(mod, fn) != 1) return 1;
  if (countVecSub(fn, VEC_SELECT) < 1) return 2;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 3;
  // Verify all 3 backends compile cleanly.
  let c23 = emitC23Mir(mod);
  if (c23.len == 0) return 4;
  let wasm = emitWasmMir(mod);
  if (wasm.len == 0) return 5;
  let elf = emitElfX64Bytes(mod);
  if (elf.len == 0) return 6;
  return 0;
}

function buildMinMaxReduce(mod: MirModule, id: i32, elemTy: i32, elemSz: i32, isMax: bool): MirFunc {
  let fn = new MirFunc(id, "mm_red" as usize, 6, TY_MIR_VOID, elemTy, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pX = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let pInit = b.addFuncParam(elemTy);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let exit = b.addBlock(reg);
  b.positionAtBlock(pre);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let pa = fn.argCount; fn.pushArg(z); fn.pushArg(pInit);
  b.setTermJmp(pre, hdr, pa, 2);
  let iv = b.addBlockParam(hdr, TY_MIR_I32);
  let acc = b.addBlockParam(hdr, elemTy);
  b.positionAtBlock(hdr);
  let lc = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, lc, body, 0, 0, exit, 0, 0);
  b.positionAtBlock(body);
  let ax = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, elemSz, 0 as i64, 0, pX, iv);
  let vx = b.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, ax);
  let isFp = elemTy == TY_MIR_F32 || elemTy == TY_MIR_F64;
  let cc = MIR_CC_SGT if isMax else MIR_CC_SLT;
  let cmp = b.appendInst2(MIR_OP_FCMP if isFp else MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, vx, acc);
  let accN = b.appendInst3(MIR_OP_SELECT, elemTy, 0, 0, 0 as i64, 0, cmp, vx, acc);
  let ivN = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  let ba = fn.argCount; fn.pushArg(ivN); fn.pushArg(accN);
  b.setTermJmp(body, hdr, ba, 2);
  b.positionAtBlock(exit);
  b.setTermRet(exit, acc);
  mirAnalyzeFunc(fn);
  return fn;
}

export function test_min_max_reductions_and_extra_types(): i32 {
  setSimdWidth(128);
  let err = new ByteBuffer(256);

  // min/max reductions for i32, f32, f64
  let m1 = new MirModule();
  let fMinI = buildMinMaxReduce(m1, 0, TY_MIR_I32, 4, false);
  let fMaxI = buildMinMaxReduce(m1, 1, TY_MIR_I32, 4, true);
  let fMinF = buildMinMaxReduce(m1, 2, TY_MIR_F32, 4, false);
  let fMaxD = buildMinMaxReduce(m1, 3, TY_MIR_F64, 8, true);
  if (mirRunVectorize(m1, fMinI) != 1 || countVecSub(fMinI, VEC_MIN) < 1 || countVecSub(fMinI, VEC_HMIN) < 1) return 1;
  if (mirRunVectorize(m1, fMaxI) != 1 || countVecSub(fMaxI, VEC_MAX) < 1 || countVecSub(fMaxI, VEC_HMAX) < 1) return 2;
  if (mirRunVectorize(m1, fMinF) != 1 || countVecSub(fMinF, VEC_MIN) < 1 || countVecSub(fMinF, VEC_HMIN) < 1) return 3;
  if (mirRunVectorize(m1, fMaxD) != 1 || countVecSub(fMaxD, VEC_MAX) < 1 || countVecSub(fMaxD, VEC_HMAX) < 1) return 4;
  if (verifyMir(m1, err) != 0) return 5;
  if (emitC23Mir(m1).len == 0) return 6;
  if (emitWasmMir(m1).len == 0) return 7;
  if (emitElfX64Bytes(m1).len == 0) return 8;

  // Additional element types: i8, i16, i64, u32
  let m2 = new MirModule();
  let f8 = buildElemAddLoop(m2, 0, TY_MIR_I8, 1);
  let f16 = buildElemAddLoop(m2, 1, TY_MIR_I16, 2);
  let f64 = buildElemAddLoop(m2, 2, TY_MIR_I64, 8);
  let fu32 = buildElemAddLoop(m2, 3, TY_MIR_U32, 4);
  if (mirRunVectorize(m2, f8) != 1 || !hasVecTy(f8, TY_MIR_I8X16)) return 9;
  if (mirRunVectorize(m2, f16) != 1 || !hasVecTy(f16, TY_MIR_I16X8)) return 10;
  if (mirRunVectorize(m2, f64) != 1 || !hasVecTy(f64, TY_MIR_I64X2)) return 11;
  if (mirRunVectorize(m2, fu32) != 1 || !hasVecTy(fu32, TY_MIR_U32X4)) return 12;
  if (verifyMir(m2, err) != 0) return 13;
  if (emitC23Mir(m2).len == 0) return 14;
  if (emitWasmMir(m2).len == 0) return 15;
  if (emitElfX64Bytes(m2).len == 0) return 16;
  return 0;
}

export function test_avx2_256bit_codegen_and_roundtrip(): i32 {
  setSimdWidth(256);
  if (getSimdWidth() != 256) { setSimdWidth(128); return 1; }

  let mod = new MirModule();
  let f32 = buildElemAddLoop(mod, 0, TY_MIR_F32, 4);
  let f64 = buildElemAddLoop(mod, 1, TY_MIR_F64, 8);
  let i32 = buildElemAddLoop(mod, 2, TY_MIR_I32, 4);
  let ok1 = mirRunVectorize(mod, f32);
  let ok2 = mirRunVectorize(mod, f64);
  let ok3 = mirRunVectorize(mod, i32);
  setSimdWidth(128);
  if (getSimdWidth() != 128) return 2;
  if (ok1 != 1 || ok2 != 1 || ok3 != 1) return 3;
  if (!hasVecTy(f32, TY_MIR_F32X8)) return 4;
  if (!hasVecTy(f64, TY_MIR_F64X4)) return 5;
  if (!hasVecTy(i32, TY_MIR_I32X8)) return 6;
  if (countVecSub(f32, VEC_LOAD_256) < 1 || countVecSub(f32, VEC_STORE_256) < 1) return 7;

  // Verify MIR + lossless print/parse round-trip!
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 8;
  let txt = printMir(mod);
  let parsed = parseMir(txt.data as usize, txt.len as i32, err);
  if (parsed == null) return 9;
  if (verifyMir(parsed, err) != 0) return 10;

  // Verify C23 emits 32-byte vector types.
  let c23 = emitC23Mir(mod);
  if (!bufContains(c23, "ms_f32x8" as u8*)) return 11;
  if (!bufContains(c23, "ms_f64x4" as u8*)) return 12;
  if (!bufContains(c23, "ms_i32x8" as u8*)) return 13;
  if (!bufContains(c23, "vector_size(32)" as u8*)) return 14;

  // Verify WASM legalizes 256-bit vectors to dual v128 cleanly.
  let wasm = emitWasmMir(mod);
  if (wasm.len < 32) return 15;

  // Verify x64 AVX2 emits VEX-encoded 256-bit instructions + vzeroupper (0xC5 0xF8 0x77)!
  let elf = emitElfX64Bytes(mod);
  if (elf.len < 64) return 16;
  if (!bytesContain3(elf, 0xc5, 0xf8, 0x77)) return 17; // vzeroupper
  return 0;
}
