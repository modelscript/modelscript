// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 1B regression tests: basic-block SLP packing & hazard rejection,
// struct-field (this.x[i]) loop vectorization, stack-slot diamond min/max reductions,
// C23 hardware SIMD overrides & loop-free bitwise/select, and WASM relaxed-SIMD FMA toggle.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CheckError, checkErrorCode } from "../../src/check/diag";
import { emitC23Mir } from "../../src/emit/c23-mir";
import { emitWasmMir, isWasmRelaxedSimd, setWasmRelaxedSimd } from "../../src/emit/wasm-mir";
import { MirFunc, MirModule } from "../../src/ir/mir";
import { MirBuilder } from "../../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../../src/ir/mir-cfg";
import {
  BUILTIN_F32X4_FLOOR,
  BUILTIN_F32X4_SQRT,
  BUILTIN_F64X2_SQRT,
  BUILTIN_I32X4_ABS,
} from "../../src/ir/types";
import {
  AS_STACK,
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_FADD,
  MIR_OP_FIELD_ADDR,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_VEC_OP,
  MIR_OP_CONST_INT,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F32X4,
  TY_MIR_F64X2,
  TY_MIR_I32,
  TY_MIR_I32X4,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VEC_ADD,
  VEC_AND,
  VEC_FMA,
  VEC_HMIN,
  VEC_LOAD_128,
  VEC_LOAD_256,
  VEC_MIN,
  VEC_OR,
  VEC_SELECT,
  VEC_STORE_128,
  VEC_STORE_256,
  VEC_XOR,
} from "../../src/ir/mir-types";
import { verifyMir } from "../../src/ir/mir-verify";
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

function countAllVecOps(fn: MirFunc): i32 {
  let c = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        if ((fn.instOp[ii] as i32) == MIR_OP_VEC_OP) c += 1;
        ii = fn.instNext[ii];
      }
    }
  }
  return c;
}

function bufHasStr(buf: ByteBuffer, needle: u8*): bool {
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

function bufHasSeq3(buf: ByteBuffer, b0: u8, b1: u8, b2: u8): bool {
  let len = buf.len as i32;
  let d = buf.data as u8*;
  for (let i = 0; i + 2 < len; i += 1) {
    unsafe { if (d[i] == b0 && d[i + 1] == b1 && d[i + 2] == b2) return true; }
  }
  return false;
}

export function test_slp_pack_4lane_add_i32(): i32 {
  let prevW = getSimdWidth();
  setSimdWidth(128);
  let mod = new MirModule();
  let fn = new MirFunc(0, "slp_add4" as usize, 8, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let blk = b.addBlock(reg);
  b.positionAtBlock(blk);
  // Distinct local stack buffers guarantee non-aliasing even with interleaved stores.
  let pA = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 1 as i64, 0);
  let pB = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 1 as i64, 0);
  let pO = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 1 as i64, 0);
  for (let k = 0; k < 4; k += 1) {
    let ck = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, k as i64, 0);
    let aa = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pA, ck);
    let ab = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pB, ck);
    let ao = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pO, ck);
    let va = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, aa);
    let vb = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ab);
    let vs = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, va, vb);
    b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ao, vs);
  }
  b.setTermRet(blk, -1);
  mirAnalyzeFunc(fn);

  let n = mirRunVectorize(mod, fn);
  setSimdWidth(prevW);
  if (n != 1) return 1;
  if (countVecSub(fn, VEC_LOAD_128) != 2) return 2;
  if (countVecSub(fn, VEC_ADD) != 1) return 3;
  if (countVecSub(fn, VEC_STORE_128) != 1) return 4;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 5;
  return 0;
}

export function test_slp_hazard_rejection(): i32 {
  let prevW = getSimdWidth();
  setSimdWidth(128);
  let mod = new MirModule();
  let fn = new MirFunc(0, "slp_haz" as usize, 7, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pO = b.addFuncParam(TY_MIR_PTR_U8);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let blk = b.addBlock(reg);
  b.positionAtBlock(blk);
  let one = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  // out[k] = out[k - 1] + 1 for k = 1..4 has loop-carried/overlapping RAW hazard!
  for (let k = 1; k <= 4; k += 1) {
    let cs = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, (k - 1) as i64, 0);
    let cd = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, k as i64, 0);
    let as0 = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pO, cs);
    let ad = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pO, cd);
    let v = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, as0);
    let s = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, v, one);
    b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ad, s);
  }
  b.setTermRet(blk, -1);
  mirAnalyzeFunc(fn);
  let n = mirRunVectorize(mod, fn);
  setSimdWidth(prevW);
  if (n != 0) return 1;
  if (countAllVecOps(fn) != 0) return 2;
  return 0;
}

export function test_slp_256bit_f32x8(): i32 {
  let prevW = getSimdWidth();
  setSimdWidth(256);
  let mod = new MirModule();
  let fn = new MirFunc(0, "slp_f32x8" as usize, 9, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let blk = b.addBlock(reg);
  b.positionAtBlock(blk);
  let pA = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 32, 1 as i64, 0);
  let pB = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 32, 1 as i64, 0);
  let pO = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 32, 1 as i64, 0);
  for (let k = 0; k < 8; k += 1) {
    let ck = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, k as i64, 0);
    let aa = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pA, ck);
    let ab = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pB, ck);
    let ao = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pO, ck);
    let va = b.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, aa);
    let vb = b.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, ab);
    let vs = b.appendInst2(MIR_OP_FADD, TY_MIR_F32, 0, 0, 0 as i64, 0, va, vb);
    b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ao, vs);
  }
  b.setTermRet(blk, -1);
  mirAnalyzeFunc(fn);
  let n = mirRunVectorize(mod, fn);
  setSimdWidth(prevW);
  if (n != 1) return 1;
  if (countVecSub(fn, VEC_LOAD_256) != 2) return 2;
  if (countVecSub(fn, VEC_STORE_256) != 1) return 3;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 4;
  return 0;
}

export function test_struct_field_loop_vectorize(): i32 {
  let prevW = getSimdWidth();
  setSimdWidth(256);
  let mod = new MirModule();
  let fn = new MirFunc(0, "vp_add" as usize, 6, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pThis = b.addFuncParam(TY_MIR_PTR_U8);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let latch = b.addBlock(reg);
  let exit = b.addBlock(reg);

  b.positionAtBlock(pre);
  let iSlot = b.appendInst0(MIR_OP_STACK_SLOT, mod.internPtrType(TY_MIR_I32, AS_STACK), 0, 0, 0 as i64, 0);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  b.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, z);
  let fxAddr = b.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, pThis);
  let fyAddr = b.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pThis);
  let fnAddr = b.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, 8, 0 as i64, 0, pThis);
  b.setTermJmp(pre, hdr, 0, 0);

  b.positionAtBlock(hdr);
  let iv = b.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let nVal = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, fnAddr);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, nVal);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);

  b.positionAtBlock(body);
  let xPtr = b.appendInst1(MIR_OP_LOAD, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, fxAddr);
  let yPtr = b.appendInst1(MIR_OP_LOAD, TY_MIR_PTR_U8, 0, 0, 0 as i64, 0, fyAddr);
  let ax = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, xPtr, iv);
  let ay = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, yPtr, iv);
  let vx = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ax);
  let vy = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ay);
  let sum = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, vx, vy);
  b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ay, sum);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iv, o);
  b.setTermJmp(body, latch, 0, 0);

  b.positionAtBlock(latch);
  b.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, ivNext);
  b.setTermJmp(latch, hdr, 0, 0);

  b.positionAtBlock(exit);
  b.setTermRet(exit, -1);

  mirAnalyzeFunc(fn);
  let n = mirRunVectorize(mod, fn);
  setSimdWidth(prevW);
  if (n != 1) return 1;
  if (countVecSub(fn, VEC_LOAD_256) < 2) return 2;
  if (countVecSub(fn, VEC_STORE_256) != 1) return 3;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 4;
  return 0;
}

export function test_stack_diamond_min_reduction(): i32 {
  let prevW = getSimdWidth();
  setSimdWidth(256);
  let mod = new MirModule();
  let fn = new MirFunc(0, "min_i32" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pX = b.addFuncParam(TY_MIR_PTR_U8);
  let pN = b.addFuncParam(TY_MIR_I32);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let pre = b.addBlock(reg);
  let hdr = b.addBlock(reg);
  let body = b.addBlock(reg);
  let thBlk = b.addBlock(reg);
  let mgBlk = b.addBlock(reg);
  let latch = b.addBlock(reg);
  let exit = b.addBlock(reg);

  b.positionAtBlock(pre);
  let mSlot = b.appendInst0(MIR_OP_STACK_SLOT, mod.internPtrType(TY_MIR_I32, AS_STACK), 0, 0, 0 as i64, 0);
  let iSlot = b.appendInst0(MIR_OP_STACK_SLOT, mod.internPtrType(TY_MIR_I32, AS_STACK), 0, 0, 0 as i64, 0);
  let big = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2147483647 as i64, 0);
  let z = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let o = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  b.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, mSlot, big);
  b.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, z);
  b.setTermJmp(pre, hdr, 0, 0);

  b.positionAtBlock(hdr);
  let iv = b.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, pN);
  b.setTermBr(hdr, cond, body, 0, 0, exit, 0, 0);

  b.positionAtBlock(body);
  let ax = b.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, pX, iv);
  let v = b.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, ax);
  let curM = b.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, mSlot);
  let lt = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, v, curM);
  b.setTermBr(body, lt, thBlk, 0, 0, mgBlk, 0, 0);

  b.positionAtBlock(thBlk);
  b.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, mSlot, v);
  b.setTermJmp(thBlk, mgBlk, 0, 0);

  b.positionAtBlock(mgBlk);
  b.setTermJmp(mgBlk, latch, 0, 0);

  b.positionAtBlock(latch);
  let ivRel = b.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let ivNext = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, ivRel, o);
  b.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, ivNext);
  b.setTermJmp(latch, hdr, 0, 0);

  b.positionAtBlock(exit);
  let res = b.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, mSlot);
  b.setTermRet(exit, res);

  mirAnalyzeFunc(fn);
  let n = mirRunVectorize(mod, fn);
  setSimdWidth(prevW);
  if (n != 1) return 1;
  if (countVecSub(fn, VEC_MIN) != 1) return 2;
  if (countVecSub(fn, VEC_HMIN) != 1) return 3;
  let err = new ByteBuffer(256);
  if (verifyMir(mod, err) != 0) return 4;
  return 0;
}

export function test_wasm_relaxed_simd_fma_toggle(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "rfma" as usize, 4, TY_MIR_VOID, TY_MIR_F32X4, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let fa = b.addFuncParam(TY_MIR_F32X4);
  let fb = b.addFuncParam(TY_MIR_F32X4);
  let fc = b.addFuncParam(TY_MIR_F32X4);
  let da = b.addFuncParam(TY_MIR_F64X2);
  let db = b.addFuncParam(TY_MIR_F64X2);
  let dc = b.addFuncParam(TY_MIR_F64X2);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let blk = b.addBlock(reg);
  b.positionAtBlock(blk);
  let rf = b.appendInst3(MIR_OP_VEC_OP, TY_MIR_F32X4, 0, VEC_FMA, 0 as i64, 0, fa, fb, fc);
  let _rd = b.appendInst3(MIR_OP_VEC_OP, TY_MIR_F64X2, 0, VEC_FMA, 0 as i64, 0, da, db, dc);
  b.setTermRet(blk, rf);
  mirAnalyzeFunc(fn);

  setWasmRelaxedSimd(false);
  if (isWasmRelaxedSimd()) return 1;
  let strictWasm = emitWasmMir(mod);
  // LEB128(0x105) = 0x85 0x02; LEB128(0x107) = 0x87 0x02
  if (bufHasSeq3(strictWasm, 0xfdu8, 0x85u8, 0x02u8)) return 2;
  if (bufHasSeq3(strictWasm, 0xfdu8, 0x87u8, 0x02u8)) return 3;

  setWasmRelaxedSimd(true);
  if (!isWasmRelaxedSimd()) { setWasmRelaxedSimd(false); return 4; }
  let relaxedWasm = emitWasmMir(mod);
  setWasmRelaxedSimd(false);
  if (!bufHasSeq3(relaxedWasm, 0xfdu8, 0x85u8, 0x02u8)) return 5;
  if (!bufHasSeq3(relaxedWasm, 0xfdu8, 0x87u8, 0x02u8)) return 6;
  return 0;
}

export function test_c23_hw_simd_overrides_and_bitwise(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "c23_vec" as usize, 7, TY_MIR_VOID, TY_MIR_I32X4, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let a = b.addFuncParam(TY_MIR_I32X4);
  let c = b.addFuncParam(TY_MIR_I32X4);
  let m = b.addFuncParam(TY_MIR_I32X4);
  let f = b.addFuncParam(TY_MIR_F32X4);
  let d = b.addFuncParam(TY_MIR_F64X2);
  let reg = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let blk = b.addBlock(reg);
  b.positionAtBlock(blk);
  let v1 = b.appendInst2(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_AND, 0 as i64, 0, a, c);
  let v2 = b.appendInst2(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_OR, 0 as i64, 0, v1, c);
  let v3 = b.appendInst2(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_XOR, 0 as i64, 0, v2, a);
  let v4 = b.appendInst3(MIR_OP_VEC_OP, TY_MIR_I32X4, 0, VEC_SELECT, 0 as i64, 0, m, v3, c);
  let _va = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_I32X4, 0, BUILTIN_I32X4_ABS, 0 as i64, 0, v4);
  let _fs = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_F32X4, 0, BUILTIN_F32X4_SQRT, 0 as i64, 0, f);
  let _ff = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_F32X4, 0, BUILTIN_F32X4_FLOOR, 0 as i64, 0, f);
  let _ds = b.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64X2, 0, BUILTIN_F64X2_SQRT, 0 as i64, 0, d);
  b.setTermRet(blk, v4);
  mirAnalyzeFunc(fn);

  let out = emitC23Mir(mod);
  if (!bufHasStr(out, "#include <immintrin.h>" as u8*)) return 1;
  if (!bufHasStr(out, "ms_hw_f32x4_sqrt" as u8*)) return 2;
  if (!bufHasStr(out, "ms_hw_f64x2_sqrt" as u8*)) return 3;
  if (!bufHasStr(out, "ms_hw_f32x4_floor" as u8*)) return 4;
  if (!bufHasStr(out, "ms_hw_i32x4_abs" as u8*)) return 5;
  if (bufHasStr(out, "for (int __i=0;__i<4;__i++)" as u8*)) return 6;
  return 0;
}
